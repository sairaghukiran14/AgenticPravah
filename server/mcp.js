// Model Context Protocol (MCP) client — zero dependencies.
//
// MCP servers are declared ONLY in a config file on the server machine (default ./mcp.json,
// env PRAVAH_MCP_CONFIG), never in workflow JSON: an imported workflow must not be able to
// launch processes or point at new endpoints. Workflows reference MCP tools by name
// (mcp__<server>__<tool>) and get them only when granted on a node, like every built-in tool —
// the engine's grants, approvals, budgets, tracing and result clipping apply unchanged.
//
// Transports: stdio (newline-delimited JSON-RPC on a child process) and Streamable HTTP
// (JSON-RPC over POST; the reply is JSON or an SSE stream).
import { PermissionError } from './tools.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'pravah', version: '0.1.0' };
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const DEFAULT_REQUEST_MS = 30_000;
const DEFAULT_CALL_MS = 60_000;
// Child processes get a minimal environment plus what the config sets explicitly, so secrets in
// Pravah's own environment (e.g. ANTHROPIC_API_KEY) never leak to third-party servers.
const SAFE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'APPDATA', 'NODE_EXTRA_CA_CERTS'];

/** "${VAR}" → process.env.VAR, so tokens can stay out of the config file. */
const expand = (v) => String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => process.env[k] ?? '');
const expandAll = (obj) => Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [k, expand(v)]));

export class McpError extends Error {
  constructor(message, code) { super(message); this.name = 'McpError'; this.code = code; }
}

// ------------------------------------------------------------------ config
/** Read and validate the config file. A missing file means "no MCP servers". */
export async function loadMcpConfig(file) {
  let raw;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { file, servers: [], errors: [] };
    return { file, servers: [], errors: [`Cannot read ${file}: ${e.message}`] };
  }
  let json;
  try { json = JSON.parse(raw); } catch (e) { return { file, servers: [], errors: [`${path.basename(file)} is not valid JSON: ${e.message}`] }; }
  const entries = Object.entries(json?.mcpServers || {});
  const servers = [];
  const errors = [];
  for (const [name, c] of entries) {
    if (!NAME_RE.test(name)) { errors.push(`Server name "${name}" must be 1-32 letters, digits, _ or -`); continue; }
    if (!c || typeof c !== 'object') { errors.push(`Server "${name}" needs a config object`); continue; }
    if (c.disabled) continue;
    if (c.approval !== undefined && c.approval !== 'always' && c.approval !== 'default') {
      errors.push(`Server "${name}": "approval" must be "always" or "default"`); continue;
    }
    if (c.access !== undefined && c.access !== 'everyone' && c.access !== 'admins') {
      errors.push(`Server "${name}": "access" must be "everyone" or "admins"`); continue;
    }
    // approval "always": every call to every tool of this server waits for a human, whatever the
    // workflow says (the workflow JSON can't switch it off; only this file can).
    const common = { name, timeoutMs: Number(c.timeoutMs) || DEFAULT_CALL_MS, approval: c.approval === 'always' ? 'always' : 'default',
      // access "admins": only admin accounts' agents may call this server (use it for servers that keep
      // state or hold credentials and do not separate accounts themselves).
      access: c.access === 'admins' ? 'admins' : 'everyone' };
    if (c.url) {
      let url;
      try { url = new URL(expand(c.url)); } catch { errors.push(`Server "${name}": invalid url`); continue; }
      if (!/^https?:$/.test(url.protocol)) { errors.push(`Server "${name}": url must be http(s)`); continue; }
      servers.push({ ...common, transport: 'http', url: url.href, headers: expandAll(c.headers) });
    } else if (c.command) {
      servers.push({
        ...common, transport: 'stdio', command: expand(c.command), args: (c.args || []).map(expand),
        env: expandAll(c.env), cwd: path.resolve(path.dirname(file), expand(c.cwd || '.')),
      });
    } else errors.push(`Server "${name}" needs "command" (stdio) or "url" (HTTP)`);
  }
  return { file, servers, errors };
}

// ------------------------------------------------------------------ transports
class StdioTransport {
  constructor(cfg) { this.cfg = cfg; this.stderr = ''; }
  start(onMessage, onClose) {
    const env = { ...Object.fromEntries(SAFE_ENV.filter((k) => process.env[k] != null).map((k) => [k, process.env[k]])), ...this.cfg.env };
    const child = spawn(this.cfg.command, this.cfg.args, { cwd: this.cfg.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; } // servers sometimes log to stdout; ignore non-JSON
        onMessage(msg);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-2000); });
    child.stdin.on('error', () => {}); // EPIPE when the child dies; reported via 'exit'
    child.on('error', (e) => onClose(new McpError(`Could not start "${this.cfg.command}": ${e.message}`)));
    child.on('exit', (code, sig) => onClose(new McpError(`Server process exited (${sig || code})${this.stderr ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''}`)));
  }
  send(msg) {
    if (!this.child || this.child.exitCode !== null) throw new McpError('Server process is not running');
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }
  close() { if (this.child && this.child.exitCode === null) { this.child.stdin.end(); this.child.kill(); } }
}

class HttpTransport {
  constructor(cfg) { this.cfg = cfg; this.sessionId = null; this.stderr = ''; }
  start(onMessage, onClose) { this.onMessage = onMessage; this.onClose = onClose; }
  /** POST one message; replies (JSON or SSE) are delivered through onMessage. */
  async send(msg, signal) {
    const headers = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION, ...this.cfg.headers,
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
    const res = await fetch(this.cfg.url, { method: 'POST', headers, body: JSON.stringify(msg), signal });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 202 || res.status === 204) return;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new McpError(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
    }
    const type = res.headers.get('content-type') || '';
    if (type.includes('text/event-stream')) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(buf[i] === '\r' ? i + 4 : i + 2);
          const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
          if (!data) continue;
          try { this.onMessage(JSON.parse(data)); } catch { /* ignore malformed event */ }
        }
      }
    } else {
      const body = await res.json();
      for (const m of Array.isArray(body) ? body : [body]) this.onMessage(m);
    }
  }
  close() {
    if (!this.sessionId) return;
    fetch(this.cfg.url, { method: 'DELETE', headers: { ...this.cfg.headers, 'mcp-session-id': this.sessionId } }).catch(() => {});
    this.sessionId = null;
  }
}

// ------------------------------------------------------------------ client
export class McpClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.name = cfg.name;
    this.status = 'idle'; // idle | connecting | ready | error | closed
    this.error = null;
    this.tools = [];
    this.serverInfo = null;
    this.nextId = 1;
    this.pending = new Map();
    this.onToolsChanged = null;
  }

  get stderr() { return this.transport?.stderr || ''; }

  /** (Re)connect: start the transport, initialize, list tools. Concurrent callers share one attempt. */
  connect() {
    if (this.status === 'connecting' && this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async doConnect() {
    this.close(true);
    this.status = 'connecting';
    this.error = null;
    this.transport = this.cfg.transport === 'http' ? new HttpTransport(this.cfg) : new StdioTransport(this.cfg);
    const transport = this.transport;
    transport.start((m) => this.handle(m), (err) => {
      if (this.transport !== transport) return; // an old transport closing after a reconnect
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      if (this.status !== 'closed') { this.status = 'error'; this.error = err.message; }
    });
    try {
      const init = await this.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
      this.serverInfo = init?.serverInfo || null;
      this.protocolVersion = init?.protocolVersion;
      await this.notify('notifications/initialized');
      await this.refreshTools();
      this.status = 'ready';
    } catch (e) {
      this.status = 'error';
      this.error = e.message;
      transport.close();
      throw e;
    }
    return this;
  }

  async refreshTools() {
    const all = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const r = await this.request('tools/list', cursor ? { cursor } : {});
      all.push(...(r?.tools || []));
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    this.tools = all.filter((t) => t && typeof t.name === 'string');
    this.onToolsChanged?.(this);
    return this.tools;
  }

  handle(msg) {
    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined) && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new McpError(msg.error.message || 'MCP error', msg.error.code));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method && msg.id != null) {
      // server → client request: we support ping only (no sampling / roots / elicitation)
      const reply = msg.method === 'ping' ? { jsonrpc: '2.0', id: msg.id, result: {} } : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Pravah does not support ${msg.method}` } };
      Promise.resolve(this.transport.send(reply)).catch(() => {});
      return;
    }
    if (msg.method === 'notifications/tools/list_changed' && this.status === 'ready') this.refreshTools().catch(() => {});
  }

  request(method, params, { signal, timeoutMs = DEFAULT_REQUEST_MS } = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      const timer = setTimeout(() => {
        this.pending.delete(id); done();
        this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' }).catch(() => {});
        reject(new McpError(`MCP server "${this.name}" did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      const onAbort = () => {
        this.pending.delete(id); done();
        this.notify('notifications/cancelled', { requestId: id, reason: 'cancelled' }).catch(() => {});
        reject(signal.reason ?? new Error('aborted'));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve: (v) => { done(); resolve(v); }, reject: (e) => { done(); reject(e); } });
      Promise.resolve()
        .then(() => this.transport.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, signal))
        .catch((e) => { if (this.pending.has(id)) { this.pending.delete(id); done(); reject(e); } });
    });
  }

  async notify(method, params) {
    await this.transport.send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  /** Call a tool; returns text. Tool-level errors (isError) throw. Reconnects once if the server went away. */
  async callTool(name, args, { signal, account } = {}) {
    if (this.status !== 'ready') {
      try { await this.connect(); } catch (e) { throw new McpError(`MCP server "${this.name}" is not connected: ${e.message}`); }
    }
    // Every server is shared by all accounts; the caller's account id goes in _meta so a server that
    // keeps state can keep each account's data apart (see examples/mcp/demo-server.mjs).
    const params = { name, arguments: args || {}, ...(account ? { _meta: { 'pravah/account': account } } : {}) };
    const r = await this.request('tools/call', params, { signal, timeoutMs: this.cfg.timeoutMs });
    const text = contentToText(r);
    if (r?.isError) throw new McpError(text || `MCP tool "${name}" reported an error`);
    return text;
  }

  close(reconnecting = false) {
    for (const p of this.pending.values()) p.reject(new McpError('MCP connection closed'));
    this.pending.clear();
    const t = this.transport;
    this.transport = null;
    t?.close();
    if (!reconnecting) this.status = 'closed';
  }

  describe() {
    return {
      name: this.name, transport: this.cfg.transport, status: this.status, error: this.error, approval: this.cfg.approval || 'default', access: this.cfg.access || 'everyone',
      target: this.cfg.transport === 'http' ? new URL(this.cfg.url).origin : [this.cfg.command, ...this.cfg.args].join(' '),
      server: this.serverInfo ? `${this.serverInfo.name || ''} ${this.serverInfo.version || ''}`.trim() : null,
      toolCount: this.tools.length, stderr: this.stderr.trim().split('\n').slice(-3).join('\n') || null,
    };
  }
}

/** MCP tool result → text the model can read. */
export function contentToText(r) {
  const parts = [];
  for (const b of r?.content || []) {
    if (b.type === 'text') parts.push(b.text);
    else if (b.type === 'image' || b.type === 'audio') parts.push(`[${b.type} ${b.mimeType || ''} omitted — ${Math.round((b.data?.length || 0) * 0.75)} bytes]`);
    else if (b.type === 'resource') parts.push(b.resource?.text ?? `[resource ${b.resource?.uri || ''}]`);
    else if (b.type === 'resource_link') parts.push(`[resource link ${b.uri}${b.name ? ` (${b.name})` : ''}]`);
  }
  if (!parts.length && r?.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  return parts.join('\n');
}

// ------------------------------------------------------------------ registry glue
/** Anthropic tool names must match ^[a-zA-Z0-9_-]{1,64}$. */
export function mcpToolName(server, tool, taken = new Set()) {
  const clean = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');
  let base = `mcp__${clean(server)}__${clean(tool)}`.slice(0, 64);
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base.slice(0, 64 - String(i).length - 1)}_${i}`;
  return name;
}

/**
 * Owns the MCP clients and keeps their tools in the shared tool registry (a Map name → tool).
 * Read-only tools (annotations.readOnlyHint) get risk "read"; everything else is "write",
 * which makes the inspector default them to *ask* (human approval) when granted.
 */
export class McpManager {
  constructor({ registry, configFile, clientFactory = (cfg) => new McpClient(cfg) }) {
    this.registry = registry;
    this.configFile = configFile;
    this.clientFactory = clientFactory;
    this.clients = new Map();
    this.configErrors = [];
  }

  async start({ waitMs = 3000 } = {}) {
    const cfg = await loadMcpConfig(this.configFile);
    this.configErrors = cfg.errors;
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
    this.syncRegistry();
    const connects = cfg.servers.map((s) => {
      const client = this.clientFactory(s);
      client.onToolsChanged = () => this.syncRegistry();
      this.clients.set(s.name, client);
      return client.connect().catch(() => {}); // status/error are on the client
    });
    // Don't hold up the server forever on a slow MCP server; it keeps connecting in the background.
    await Promise.race([Promise.all(connects), new Promise((r) => setTimeout(r, waitMs))]);
    this.syncRegistry();
    return this.status();
  }

  syncRegistry() {
    for (const [name, t] of this.registry) if (t.source?.type === 'mcp') this.registry.delete(name);
    const taken = new Set(this.registry.keys());
    for (const client of this.clients.values()) {
      for (const t of client.tools) {
        const name = mcpToolName(client.name, t.name, taken);
        taken.add(name);
        const ann = t.annotations || {};
        const always = client.cfg?.approval === 'always';
        this.registry.set(name, {
          name,
          risk: ann.readOnlyHint && !always ? 'read' : 'write',
          ...(always ? { requireApproval: true } : {}),
          ...(client.cfg?.access === 'admins' ? { adminsOnly: true } : {}),
          source: { type: 'mcp', server: client.name, tool: t.name, destructive: ann.destructiveHint !== false && !ann.readOnlyHint, openWorld: ann.openWorldHint !== false },
          description: `${t.title || t.annotations?.title ? `${t.title || t.annotations.title}: ` : ''}${t.description || '(no description)'} [MCP server "${client.name}"]`,
          input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
          run: async (input, ctx) => {
            if (client.cfg?.access === 'admins' && ctx.userRole && ctx.userRole !== 'admin') {
              throw new PermissionError(`MCP server "${client.name}" is limited to admin accounts`);
            }
            return client.callTool(t.name, input, { signal: ctx.signal, account: ctx.userId || undefined });
          },
        });
      }
    }
  }

  status() {
    return { configFile: this.configFile, errors: this.configErrors, servers: [...this.clients.values()].map((c) => c.describe()) };
  }

  closeAll() { for (const c of this.clients.values()) c.close(); }
}
