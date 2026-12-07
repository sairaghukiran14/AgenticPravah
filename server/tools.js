// Tool registry. Every tool declares a risk class and enforces its own permission checks.
// Agents only see tools that are explicitly granted on their node (deny by default).
import fs from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { parse, evaluate, MATH_FUNCTIONS, MATH_SCOPE } from '../shared/expr.js';
import { keyAllowed } from './memory.js';

export class PermissionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PermissionError';
  }
}

const MAX_FILE = 200_000;
const MAX_FETCH = 100_000;

// ---------- network guard ----------
export function hostAllowed(host, patterns) {
  const list = String(patterns || '').split(/[\s,]+/).filter(Boolean).map((p) => p.toLowerCase());
  const h = host.toLowerCase();
  return list.some((p) => p === '*' || p === h || (p.startsWith('*.') && (h === p.slice(2) || h.endsWith(p.slice(1)))));
}

export function isPrivateAddress(addr) {
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (net.isIPv6(addr)) {
    const l = addr.toLowerCase();
    if (l.startsWith('::ffff:')) return isPrivateAddress(l.slice(7));
    if (l.startsWith('64:ff9b:')) return true; // NAT64 can reach IPv4 private space
    return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe8') || l.startsWith('fe9') || l.startsWith('fea') || l.startsWith('feb');
  }
  return true;
}

/**
 * DNS-rebinding-safe lookup: the addresses checked here are the addresses the socket connects to.
 * (Checking with one lookup and then letting fetch() resolve again would let a hostile DNS server
 * answer "public" to the check and "127.0.0.1" to the connection.)
 */
function pinnedLookup(resolve, isBlocked) {
  return (hostname, opts, cb) => {
    resolve(hostname).then((addrs) => {
      if (!addrs.length) return cb(Object.assign(new Error(`Could not resolve ${hostname}`), { code: 'ENOTFOUND' }));
      const bad = addrs.find((a) => isBlocked(a.address));
      if (bad) return cb(new PermissionError(`"${hostname}" resolves to a private/loopback address (${bad.address}); blocked`));
      if (opts?.all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    }, cb);
  };
}

/** One GET with node:http(s), body capped at MAX_FETCH (+1 to detect truncation). */
function getOnce(url, { lookup, signal }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method: 'GET', lookup, signal, agent: false,
      headers: { 'user-agent': 'AgenticPravah/0.1', accept: 'text/*,application/json;q=0.9,*/*;q=0.5', 'accept-encoding': 'identity' },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        chunks.push(c);
        size += c.length;
        if (size > MAX_FETCH) res.destroy(); // enough: we only keep MAX_FETCH
      });
      const done = () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      res.on('end', done);
      res.on('close', done);
      res.on('error', (e) => (size > MAX_FETCH ? done() : reject(e)));
    });
    req.on('error', reject);
    req.end();
  });
}

async function guardedFetch(rawUrl, allowedHosts, signal, net0, hops = 0) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error(`Invalid URL: ${rawUrl}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new PermissionError(`Protocol ${url.protocol} is not allowed`);
  if (!hostAllowed(url.hostname, allowedHosts)) {
    throw new PermissionError(`Host "${url.hostname}" is not in this agent's allowed hosts`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && net0.isBlocked(host)) throw new PermissionError(`"${host}" is a private/loopback address; blocked`);
  const res = await getOnce(url, {
    lookup: pinnedLookup(net0.resolve, net0.isBlocked),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)].filter(Boolean)),
  });
  if (res.status >= 300 && res.status < 400 && res.headers.location) {
    if (hops >= 3) throw new Error('Too many redirects');
    // every hop is checked again: allow-list, protocol, address
    return guardedFetch(new URL(res.headers.location, url).toString(), allowedHosts, signal, net0, hops + 1);
  }
  const text = res.body.subarray(0, MAX_FETCH).toString('utf8');
  return `HTTP ${res.status}\n${text}${res.body.length > MAX_FETCH ? '\n…[truncated]' : ''}`;
}

// ---------- filesystem sandbox ----------
async function resolveInWorkspace(root, rel, { mustExist = false } = {}) {
  // The server's shared registry has no root of its own; each run passes its account's folder.
  if (!root) throw new PermissionError('File tools have no workspace in this run');
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('path is required');
  await fs.mkdir(root, { recursive: true });
  const realRoot = await fs.realpath(root);
  const target = path.resolve(realRoot, rel);
  const within = (p) => p === realRoot || p.startsWith(realRoot + path.sep);
  if (!within(target)) throw new PermissionError('Path escapes the workspace sandbox');
  // Resolve symlinks on the deepest existing ancestor to stop symlink escapes.
  let probe = target;
  for (;;) {
    try { const real = await fs.realpath(probe); if (!within(real)) throw new PermissionError('Path escapes the workspace sandbox'); break; }
    catch (e) { if (e instanceof PermissionError) throw e; if (probe === realRoot) break; probe = path.dirname(probe); }
  }
  if (mustExist) await fs.access(target);
  return target;
}

const str = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

const systemResolve = (hostname) => dns.lookup(hostname, { all: true });

/**
 * @param {object} o
 * @param {string} o.workspaceDir
 * @param {object} [o.network]  tests only: { resolve(hostname) → [{address, family}], isBlocked(address) }
 */
export function createTools({ workspaceDir, network = {} }) {
  const net0 = { resolve: network.resolve || systemResolve, isBlocked: network.isBlocked || isPrivateAddress };
  const tools = new Map();
  const add = (t) => tools.set(t.name, t);

  add({
    name: 'calculator',
    risk: 'safe',
    description: 'Evaluate an arithmetic expression. Supports + - * / % ^, parentheses, pi, e, sqrt, pow, round, min, max, abs, log.',
    input_schema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] },
    async run({ expression }) {
      const v = evaluate(parse(String(expression)), MATH_SCOPE, MATH_FUNCTIONS);
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('Expression did not produce a finite number');
      return String(Number(v.toPrecision(12)));
    },
  });

  add({
    name: 'current_time',
    risk: 'safe',
    description: 'Get the current date and time (ISO 8601, UTC).',
    input_schema: { type: 'object', properties: {} },
    async run() { return new Date().toISOString(); },
  });

  add({
    name: 'json_extract',
    risk: 'safe',
    description: 'Extract a value from a JSON string using a dotted path, e.g. "items.0.name".',
    input_schema: { type: 'object', properties: { json: { type: 'string' }, path: { type: 'string' } }, required: ['json', 'path'] },
    async run({ json, path: p }) {
      let v = JSON.parse(String(json));
      for (const part of String(p).split('.').filter(Boolean)) {
        if (v == null || typeof v !== 'object' || !Object.hasOwn(v, part)) return 'null';
        v = v[part];
      }
      return str(v);
    },
  });

  add({
    name: 'http_fetch',
    risk: 'network',
    description: 'HTTP GET a URL and return the response text. Only hosts allowed on the agent are reachable; private addresses are always blocked.',
    input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    async run({ url }, ctx) {
      return guardedFetch(String(url), ctx.permissions.allowedHosts, ctx.signal, net0);
    },
  });

  add({
    name: 'list_files',
    risk: 'read',
    description: 'List files in the workspace sandbox directory (default: root).',
    input_schema: { type: 'object', properties: { path: { type: 'string' } } },
    async run({ path: p = '.' }, ctx = {}) {
      const dir = await resolveInWorkspace(ctx.workspaceDir || workspaceDir, p || '.');
      const items = await fs.readdir(dir, { withFileTypes: true });
      return items.map((d) => (d.isDirectory() ? d.name + '/' : d.name)).join('\n') || '(empty)';
    },
  });

  add({
    name: 'read_file',
    risk: 'read',
    description: 'Read a UTF-8 text file from the workspace sandbox.',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run({ path: p }, ctx = {}) {
      const file = await resolveInWorkspace(ctx.workspaceDir || workspaceDir, p, { mustExist: true });
      const buf = await fs.readFile(file);
      return buf.subarray(0, MAX_FILE).toString('utf8') + (buf.length > MAX_FILE ? '\n…[truncated]' : '');
    },
  });

  add({
    name: 'write_file',
    risk: 'write',
    description: 'Write (overwrite) a UTF-8 text file in the workspace sandbox. Creates folders as needed.',
    input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    async run({ path: p, content }, ctx = {}) {
      const text = String(content ?? '');
      if (text.length > MAX_FILE) throw new Error(`Content too large (max ${MAX_FILE} chars)`);
      const file = await resolveInWorkspace(ctx.workspaceDir || workspaceDir, p);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text, 'utf8');
      return `Wrote ${text.length} chars to ${path.relative(ctx.workspaceDir || workspaceDir, file)}`;
    },
  });

  add({
    name: 'memory_list',
    risk: 'memory',
    description: 'List the keys in shared memory that this agent may read.',
    input_schema: { type: 'object', properties: {} },
    async run(_, ctx) {
      const keys = ctx.memory.keys().filter((k) => keyAllowed(ctx.permissions.memoryRead, k));
      return keys.length ? keys.join('\n') : '(no readable keys)';
    },
  });

  add({
    name: 'memory_get',
    risk: 'memory',
    description: 'Read a value from shared memory (shared by all agents in this workflow).',
    input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    async run({ key }, ctx) {
      if (!keyAllowed(ctx.permissions.memoryRead, String(key))) throw new PermissionError(`Not allowed to read memory key "${key}"`);
      ctx.onMemoryRead?.([String(key)]);
      return ctx.memory.has(String(key)) ? ctx.memory.get(String(key)) : '(not set)';
    },
  });

  add({
    name: 'memory_set',
    risk: 'memory',
    description: 'Write a value to shared memory so other agents can use it. mode: "replace" (default) or "append".',
    input_schema: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' }, mode: { type: 'string', enum: ['replace', 'append'] } },
      required: ['key', 'value'],
    },
    async run({ key, value, mode }, ctx) {
      if (!keyAllowed(ctx.permissions.memoryWrite, String(key))) throw new PermissionError(`Not allowed to write memory key "${key}"`);
      const entry = ctx.writeMemory(String(key), String(value), mode === 'append' ? 'append' : 'replace');
      return `Saved "${key}" (v${entry.version})`;
    },
  });

  return tools;
}

/** Public description of tools for the UI / model. */
export function describeTools(tools) {
  return [...tools.values()].map(({ name, description, risk, input_schema, source, requireApproval }) => ({ name, description, risk, input_schema, ...(requireApproval ? { requireApproval: true } : {}), ...(source ? { source: { type: source.type, server: source.server, tool: source.tool } } : {}) }));
}
