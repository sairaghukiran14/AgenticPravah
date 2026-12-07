// Security batch: G3 (DNS-rebinding-safe http_fetch), G6 (workflow shape validation),
// G11 (versioned example seeding) and G12 (per-server "approval": "always" for MCP).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTools } from '../server/tools.js';
import { checkShape } from '../shared/schema.js';
import { validateWorkflow } from '../shared/graph.js';
import { Store } from '../server/store.js';
import { SEED_WORKFLOWS, applySeeds } from '../server/seeds.js';
import { loadMcpConfig, McpManager } from '../server/mcp.js';
import { Run } from '../server/engine.js';
import { ROOT, startServer, stopServer, signIn } from './helpers.js';

const tmp = (p = 'pravah-sec-') => fs.mkdtemp(path.join(os.tmpdir(), p));
const DEMO = path.join(ROOT, 'examples/mcp/demo-server.mjs');

// ================================================================ G3: http_fetch
/** A local HTTP server standing in for "the internet". Records the Host header of each request. */
async function originServer() {
  const hosts = [];
  const srv = http.createServer((req, res) => {
    hosts.push(req.headers.host);
    if (req.url === '/big') { res.end('x'.repeat(150_000)); return; }
    if (req.url.startsWith('/redirect?to=')) { res.writeHead(302, { location: decodeURIComponent(req.url.slice(13)) }); res.end(); return; }
    res.end(`hello from ${req.headers.host}`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: srv.address().port, hosts, close: () => new Promise((r) => srv.close(r)) };
}

/**
 * Tools whose DNS is a scripted table. Only 127.0.0.1 counts as "public" here, so the test can
 * reach its own server while every other address plays the part of a private one.
 */
function fakeNet(table) {
  const calls = [];
  const resolve = async (host) => {
    calls.push(host);
    const v = table[host];
    const addr = typeof v === 'function' ? v(calls.filter((h) => h === host).length) : v;
    return addr ? [{ address: addr, family: 4 }] : [];
  };
  return { calls, network: { resolve, isBlocked: (a) => a !== '127.0.0.1' } };
}
const fetchVia = (tools, url, allowedHosts = '*') => tools.get('http_fetch').run({ url }, { permissions: { allowedHosts }, signal: undefined });

test('G3 http_fetch: connects to the address it checked (one lookup per request, no second resolution)', async () => {
  const o = await originServer();
  try {
    const { calls, network } = fakeNet({ 'public.test': '127.0.0.1' });
    const tools = createTools({ workspaceDir: await tmp(), network });
    const out = await fetchVia(tools, `http://public.test:${o.port}/`, 'public.test');
    assert.match(out, /^HTTP 200\nhello from public\.test:/);
    assert.deepEqual(calls, ['public.test'], 'resolved exactly once; the socket used that answer');
    assert.equal(o.hosts[0], `public.test:${o.port}`, 'request reached the pinned address with the original Host header');
  } finally { await o.close(); }
});

test('G3 http_fetch: a name that rebinds to a private address is blocked on the request that sees it', async () => {
  const o = await originServer();
  try {
    // 1st answer public, 2nd answer private: the classic rebinding pattern
    const { network } = fakeNet({ 'rebind.test': (n) => (n === 1 ? '127.0.0.1' : '10.0.0.7') });
    const tools = createTools({ workspaceDir: await tmp(), network });
    assert.match(await fetchVia(tools, `http://rebind.test:${o.port}/`), /HTTP 200/);
    await assert.rejects(fetchVia(tools, `http://rebind.test:${o.port}/`), /resolves to a private\/loopback address \(10\.0\.0\.7\)/);
    assert.equal(o.hosts.length, 1, 'the blocked request never reached any server');
  } finally { await o.close(); }
});

test('G3 http_fetch: any private address among several answers blocks the request', async () => {
  const tools = createTools({ workspaceDir: await tmp(), network: {
    resolve: async () => [{ address: '127.0.0.1', family: 4 }, { address: '192.168.1.5', family: 4 }],
    isBlocked: (a) => a !== '127.0.0.1',
  } });
  await assert.rejects(fetchVia(tools, 'http://mixed.test/'), /192\.168\.1\.5/);
});

test('G3 http_fetch: every redirect hop is re-checked (allow-list and address)', async () => {
  const o = await originServer();
  try {
    const { network } = fakeNet({ 'public.test': '127.0.0.1', 'internal.test': '10.1.2.3', 'other.test': '127.0.0.1' });
    const tools = createTools({ workspaceDir: await tmp(), network });
    const to = (u) => `http://public.test:${o.port}/redirect?to=${encodeURIComponent(u)}`;
    await assert.rejects(fetchVia(tools, to(`http://internal.test:${o.port}/`)), /private\/loopback/);
    await assert.rejects(fetchVia(tools, to(`http://other.test:${o.port}/`), 'public.test'), /not in this agent's allowed hosts/);
    await assert.rejects(fetchVia(tools, to('file:///etc/passwd')), /Protocol file: is not allowed/);
    assert.match(await fetchVia(tools, to(`http://public.test:${o.port}/ok`)), /hello from public\.test/);
  } finally { await o.close(); }
});

test('G3 http_fetch: default policy blocks loopback and private literals in every spelling', async () => {
  const tools = createTools({ workspaceDir: await tmp() });
  for (const u of ['http://127.0.0.1/', 'http://0x7f000001/', 'http://2130706433/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/', 'http://10.0.0.1/', 'http://localhost/']) {
    await assert.rejects(fetchVia(tools, u), /private\/loopback|blocked/, u);
  }
});

test('G3 http_fetch: response body is capped at 100 KB', async () => {
  const o = await originServer();
  try {
    const { network } = fakeNet({ 'public.test': '127.0.0.1' });
    const out = await fetchVia(createTools({ workspaceDir: await tmp(), network }), `http://public.test:${o.port}/big`);
    assert.ok(out.endsWith('…[truncated]'));
    assert.ok(out.length < 100_100);
  } finally { await o.close(); }
});

// ================================================================ G6: shape validation
const goodWf = () => ({
  id: 'wf_ok', name: 'ok', settings: { memoryScope: 'run', onError: 'stop', maxParallel: 4 }, seedMemory: { k: 'v' },
  nodes: [
    { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} },
    { id: 'a', type: 'agent', name: 'A', x: 1, y: 1, config: { model: 'mock/simulator', systemPrompt: '', prompt: '{{inputs}}', temperature: null, maxTokens: 512, tools: [{ name: 'calculator', approval: false }], permissions: { allowedHosts: '', maxToolCalls: 3 }, memory: { reads: '', writeKey: '', writeMode: 'replace' } } },
    { id: 'out', type: 'output', name: 'Out', x: 2, y: 2, config: { template: '{{inputs}}' } },
  ],
  edges: [{ id: 'e1', from: 'in', fromPort: 'out', to: 'a' }, { id: 'e2', from: 'a', fromPort: 'out', to: 'out' }],
});

test('G6 schema: every shipped example passes; a good workflow has no shape problems', () => {
  for (const wf of SEED_WORKFLOWS) assert.deepEqual(checkShape(wf), [], wf.id);
  assert.deepEqual(checkShape(goodWf()), []);
});

test('G6 schema: wrong types and out-of-range values are reported per field and per node', () => {
  const wf = goodWf();
  Object.assign(wf.settings, { onError: 'explode', maxParallel: 0, maxRunTokens: -5, memoryScope: 'forever', onTruncation: 'ignore' });
  wf.seedMemory = { k: 42 };
  Object.assign(wf.nodes[1].config, { temperature: 3, maxTokens: '2048', model: 7, tools: [{ name: 'calculator' }, { name: 'calculator' }, { approval: true }], permissions: { maxToolCalls: 500, allowedHosts: ['a.com'] }, memory: { writeMode: 'merge' } });
  wf.edges.push({ id: 'e2', from: 'a', to: 'out', fromPort: 'sideways', maxIterations: 0 });
  const msgs = checkShape(wf).map((p) => p.message).join('\n');
  for (const re of [/"When a node fails" must be one of: stop, continue/, /Max parallel nodes must be a whole number from 1 to 64/, /Token budget per run/, /Memory scope must be one of/,
    /"When an answer is cut off" must be one of/, /Initial memory "k" must be text/, /Agent "A": temperature must be a number from 0 to 1/, /Agent "A": max tokens must be a whole number/,
    /Agent "A": model must be text/, /tool "calculator" is granted twice/, /tools\[2\] needs a name/, /Agent "A": max tool calls must be a whole number from 0 to 50/, /Agent "A": allowedHosts must be text/,
    /memory write mode must be one of: replace, append/, /Edge id "e2" is used twice/, /fromPort must be one of/, /maxIterations must be a whole number/]) {
    assert.match(msgs, re);
  }
  const perNode = checkShape(wf).filter((p) => p.nodeId === 'a');
  assert.ok(perNode.length >= 8, 'node problems carry the node id so the canvas can highlight it');
});

test('G6 schema: structural garbage is rejected before graph checks run', () => {
  assert.match(validateWorkflow({ nodes: 'x', edges: [] }).errors[0].message, /needs "nodes" and "edges"/);
  assert.match(validateWorkflow({ nodes: [null], edges: [] }).errors[0].message, /nodes\[0\] must be an object/);
  assert.match(validateWorkflow({ nodes: [{ id: '../etc', type: 'input' }], edges: [] }).errors[0].message, /invalid id/);
  assert.match(validateWorkflow({ nodes: [{ id: 'x', type: 'shell' }], edges: [] }).errors[0].message, /unknown type "shell"/);
  const wf = goodWf(); wf.settings = 'fast';
  assert.match(validateWorkflow(wf).errors[0].message, /settings must be an object/);
});

test('G6 server: save and run refuse invalid workflows with the problems listed; /api/validate reports them', async () => {
  const dir = await tmp();
  const s = await startServer(path.join(dir, 'data'));
  const { api } = await signIn(s.base);
  const apiAt = (_base, ...rest) => api(...rest);
  try {
    const bad = goodWf(); bad.nodes[1].config.temperature = 9; bad.settings.onError = 'explode';
    const put = await apiAt(s.base, 'PUT', '/api/workflows/wf_ok', bad);
    assert.equal(put.status, 400);
    assert.match(put.body.error, /Invalid workflow: .*"When a node fails".*temperature/);
    assert.equal((await apiAt(s.base, 'GET', '/api/workflows/wf_ok')).status, 404, 'nothing was stored');
    assert.equal((await apiAt(s.base, 'POST', '/api/workflows', bad)).status, 400, 'import is checked too');
    const run = await apiAt(s.base, 'POST', '/api/runs', { workflow: bad });
    assert.equal(run.status, 400);
    const v = await apiAt(s.base, 'POST', '/api/validate', bad);
    assert.equal(v.status, 200);
    assert.ok(v.body.errors.some((e) => /temperature/.test(e.message) && e.nodeId === 'a'));
    assert.equal((await apiAt(s.base, 'PUT', '/api/workflows/wf_ok', goodWf())).status, 200);
  } finally { await stopServer(s.proc); await fs.rm(dir, { recursive: true, force: true }); }
});

test('G6 engine: a stored workflow that went bad fails at run start with a clear message', async () => {
  const wf = goodWf(); wf.nodes[1].config.maxTokens = 'lots';
  const r = new Run({ workflow: wf, input: 'x', tools: createTools({ workspaceDir: await tmp() }), workspaceDir: await tmp() });
  await r.start();
  assert.equal(r.status, 'failed');
  assert.match(r.error, /Invalid workflow: Agent "A": max tokens must be a whole number/);
});

// ================================================================ G11: versioned seeding
async function storeAt() { const dir = await tmp(); const s = new Store(dir); await s.init(); return s; }
const ids = async (store) => (await store.list('workflows')).map((w) => w.id).sort();
const extra = { ...structuredClone(SEED_WORKFLOWS[0]), id: 'wf_future_example', name: 'Future example' };

test('G11 seeds: a fresh install gets every example and records what it was offered', async () => {
  const store = await storeAt();
  const added = await applySeeds(store);
  assert.deepEqual(added.sort(), SEED_WORKFLOWS.map((w) => w.id).sort());
  assert.ok(added.includes('wf_mcp_demo'));
  const meta = JSON.parse(await fs.readFile(path.join(store.dir, 'seeds.json'), 'utf8'));
  assert.deepEqual(meta.offered.sort(), added.sort());
  assert.deepEqual(await applySeeds(store), [], 'second start adds nothing');
});

test('G11 seeds: new examples reach existing installs; deleted examples stay deleted; edits are kept', async () => {
  const store = await storeAt();
  await applySeeds(store);
  await store.remove('workflows', 'wf_perspectives'); // user deleted one
  const edited = { ...(await store.read('workflows', 'wf_research_review')), name: 'My edited copy' };
  await store.write('workflows', 'wf_research_review', edited);
  const added = await applySeeds(store, [...SEED_WORKFLOWS, extra]);
  assert.deepEqual(added, ['wf_future_example'], 'only the new example is written');
  assert.ok(!(await ids(store)).includes('wf_perspectives'), 'deleted example not resurrected');
  assert.equal((await store.read('workflows', 'wf_research_review')).name, 'My edited copy');
});

test('G11 seeds: an install from before seed tracking gets only the examples it never had', async () => {
  const store = await storeAt();
  // what an old install looks like: two of the original three examples left, plus a workflow of the user's
  await store.write('workflows', 'wf_research_review', SEED_WORKFLOWS[0]);
  await store.write('workflows', 'wf_mine', { ...goodWf(), id: 'wf_mine' });
  const added = await applySeeds(store);
  assert.deepEqual(added, ['wf_mcp_demo']);
  assert.deepEqual(await ids(store), ['wf_mcp_demo', 'wf_mine', 'wf_research_review'], 'legacy examples the user deleted are not re-added');
});

test('G11 seeds: a user workflow that already uses a new example\'s id is never overwritten', async () => {
  const store = await storeAt();
  await applySeeds(store);
  await store.write('workflows', 'wf_future_example', { ...goodWf(), id: 'wf_future_example', name: 'Mine' });
  assert.deepEqual(await applySeeds(store, [...SEED_WORKFLOWS, extra]), []);
  assert.equal((await store.read('workflows', 'wf_future_example')).name, 'Mine');
});

// ================================================================ G12: approval "always"
async function demoManager(serverCfg) {
  const dir = await tmp();
  const file = path.join(dir, 'mcp.json');
  await fs.writeFile(file, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [DEMO], ...serverCfg } } }));
  const ws = await tmp();
  const registry = createTools({ workspaceDir: ws });
  const mgr = new McpManager({ registry, configFile: file });
  await mgr.start({ waitMs: 5000 });
  return { mgr, registry, ws };
}

test('G12 mcp config: "approval" accepts "always" or "default" only', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'mcp.json');
  await fs.writeFile(file, JSON.stringify({ mcpServers: { a: { command: 'x', approval: 'always' }, b: { command: 'x' }, c: { command: 'x', approval: 'never' } } }));
  const cfg = await loadMcpConfig(file);
  assert.deepEqual(cfg.servers.map((s) => [s.name, s.approval]), [['a', 'always'], ['b', 'default']]);
  assert.match(cfg.errors[0], /Server "c": "approval" must be "always" or "default"/);
});

test('G12 approval "always": even read-only tools are write-risk, and every call waits for a human whatever the workflow says', async () => {
  const { mgr, registry, ws } = await demoManager({ approval: 'always' });
  try {
    assert.equal(mgr.status().servers[0].approval, 'always');
    const t = registry.get('mcp__demo__text_stats');
    assert.equal(t.risk, 'write');
    assert.equal(t.requireApproval, true);
    // The workflow grants it with approval: false, and the run still pauses.
    const wf = goodWf();
    wf.nodes[1].config.model = 'mock/simulator';
    wf.nodes[1].config.tools = [{ name: 'mcp__demo__text_stats', approval: false }];
    const r = new Run({ workflow: wf, input: 'Count these words please.', tools: registry, workspaceDir: ws });
    r.start();
    while (!r.pendingApprovals().length) { if (r.status !== 'running' && r.status !== 'pending') break; await new Promise((res) => setTimeout(res, 10)); }
    assert.equal(r.pendingApprovals()[0]?.tool, 'mcp__demo__text_stats', 'call paused for approval');
    r.resolveApproval(r.pendingApprovals()[0].approvalId, false);
    await r.done;
    assert.ok(r.events.some((e) => e.type === 'permission.denied' && e.data.kind === 'approval'));
  } finally { mgr.closeAll(); }
});

test('G12 default servers keep the annotation-based risk and the workflow\'s own approval choice', async () => {
  const { mgr, registry } = await demoManager({});
  try {
    assert.equal(registry.get('mcp__demo__text_stats').risk, 'read');
    assert.equal(registry.get('mcp__demo__text_stats').requireApproval, undefined);
  } finally { mgr.closeAll(); }
});

test('MCP tools demo example runs offline: Simulator calls the demo tools, the write waits for approval', async () => {
  const { mgr, registry, ws } = await demoManager({});
  try {
    const wf = structuredClone(SEED_WORKFLOWS.find((w) => w.id === 'wf_mcp_demo'));
    assert.deepEqual(validateWorkflow(wf, { toolAvailable: (n) => registry.has(n) }).warnings, []);
    const r = new Run({ workflow: wf, input: wf.nodes[0].config.defaultInput, tools: registry, workspaceDir: ws });
    r.start();
    while (!r.pendingApprovals().length) await new Promise((res) => setTimeout(res, 10));
    assert.equal(r.pendingApprovals()[0].tool, 'mcp__demo__notes_add');
    r.resolveApproval(r.pendingApprovals()[0].approvalId, true);
    await r.done;
    assert.equal(r.status, 'completed', r.error);
    const used = r.events.filter((e) => e.type === 'tool.result' && e.data.ok).map((e) => e.data.tool);
    assert.deepEqual(used, ['mcp__demo__text_stats', 'mcp__demo__notes_add', 'mcp__demo__notes_list']);
  } finally { mgr.closeAll(); }
});
