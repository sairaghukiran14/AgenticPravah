// MCP support: config loading, stdio + Streamable HTTP transports, registry integration and
// the engine's permission model applied to MCP tools.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMcpConfig, McpClient, McpManager, McpError, mcpToolName, contentToText } from '../server/mcp.js';
import { Run, TOOL_RESULT_LIMIT } from '../server/engine.js';
import { createTools } from '../server/tools.js';
import { validateWorkflow } from '../shared/graph.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = path.join(ROOT, 'examples/mcp/demo-server.mjs');
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'pravah-mcp-'));
const demoCfg = (extra = {}) => ({ name: 'demo', transport: 'stdio', command: process.execPath, args: [DEMO], env: { DEMO_TEST_TOOLS: '1' }, cwd: ROOT, timeoutMs: 5000, ...extra });

// ---------------------------------------------------------------- config
test('mcp config: missing file = no servers; validation, ${VAR} expansion, relative cwd, disabled', async () => {
  const dir = await tmp();
  assert.deepEqual((await loadMcpConfig(path.join(dir, 'nope.json'))).servers, []);
  const file = path.join(dir, 'mcp.json');
  process.env.PRAVAH_TEST_TOKEN = 'tok123';
  await fs.writeFile(file, JSON.stringify({ mcpServers: {
    local: { command: 'node', args: ['server.mjs', '${PRAVAH_TEST_TOKEN}'], env: { KEY: '${PRAVAH_TEST_TOKEN}' }, cwd: 'sub' },
    remote: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${PRAVAH_TEST_TOKEN}' } },
    off: { command: 'node', disabled: true },
    'bad name!': { command: 'x' },
    nothing: {},
    ftp: { url: 'ftp://x' },
  } }));
  const cfg = await loadMcpConfig(file);
  delete process.env.PRAVAH_TEST_TOKEN;
  assert.deepEqual(cfg.servers.map((s) => s.name), ['local', 'remote']);
  const local = cfg.servers[0];
  assert.deepEqual(local.args, ['server.mjs', 'tok123']);
  assert.equal(local.env.KEY, 'tok123');
  assert.equal(local.cwd, path.join(dir, 'sub'));
  assert.equal(cfg.servers[1].headers.Authorization, 'Bearer tok123');
  assert.equal(cfg.errors.length, 3);
  await fs.writeFile(file, '{ not json');
  assert.match((await loadMcpConfig(file)).errors[0], /not valid JSON/);
});

test('mcp: tool names are API-safe, unique and ≤ 64 chars', () => {
  assert.equal(mcpToolName('demo', 'text_stats'), 'mcp__demo__text_stats');
  assert.equal(mcpToolName('my.srv', 'get/item'), 'mcp__my_srv__get_item');
  const long = mcpToolName('s', 'x'.repeat(100));
  assert.equal(long.length, 64);
  const taken = new Set([long]);
  const second = mcpToolName('s', 'x'.repeat(100), taken);
  assert.notEqual(second, long);
  assert.ok(second.length <= 64);
  assert.equal(contentToText({ content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }), 'a\n[image image/png omitted — 3 bytes]');
  assert.equal(contentToText({ content: [], structuredContent: { ok: 1 } }), '{"ok":1}');
});

// ---------------------------------------------------------------- stdio client
test('mcp stdio: connect, list, call, tool errors, timeouts, cancellation', async () => {
  const c = new McpClient(demoCfg());
  try {
    await c.connect();
    assert.equal(c.status, 'ready');
    assert.equal(c.describe().server, 'pravah-demo 1.0.0');
    assert.ok(c.tools.some((t) => t.name === 'text_stats'));
    assert.match(await c.callTool('text_stats', { text: 'One two three. Four.' }), /words: 4\nsentences: 2/);
    await assert.rejects(c.callTool('fail', {}), (e) => e instanceof McpError && /always fails/.test(e.message));
    await assert.rejects(c.callTool('nope', {}), /Unknown tool/);

    const ac = new AbortController();
    const p = c.callTool('sleep', { ms: 3000 }, { signal: ac.signal });
    setTimeout(() => ac.abort(new Error('stop!')), 50);
    await assert.rejects(p, /stop!/);
    assert.equal(await c.callTool('notes_list', {}), '(no notes yet)', 'still usable after a cancelled call');

    const slow = new McpClient(demoCfg({ timeoutMs: 100 }));
    await slow.connect();
    await assert.rejects(slow.callTool('sleep', { ms: 2000 }), /did not answer tools\/call within/);
    slow.close();
  } finally { c.close(); }
});

test('mcp stdio: child gets a minimal environment (no Pravah secrets) plus its own env', async () => {
  process.env.ANTHROPIC_API_KEY_TEST_LEAK = 'secret';
  const c = new McpClient(demoCfg({ env: { DEMO_TEST_TOOLS: '1', MY_TOKEN: 'x' } }));
  try {
    await c.connect();
    assert.equal(await c.callTool('env', { name: 'ANTHROPIC_API_KEY_TEST_LEAK' }), 'ANTHROPIC_API_KEY_TEST_LEAK is not set');
    assert.equal(await c.callTool('env', { name: 'MY_TOKEN' }), 'MY_TOKEN is set');
    assert.equal(await c.callTool('env', { name: 'PATH' }), 'PATH is set');
  } finally { c.close(); delete process.env.ANTHROPIC_API_KEY_TEST_LEAK; }
});

test('mcp stdio: a crashed server is reported and reconnected on the next call', async () => {
  const c = new McpClient(demoCfg());
  try {
    await c.connect();
    c.transport.child.kill('SIGKILL');
    for (let i = 0; i < 50 && c.status !== 'error'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(c.status, 'error');
    assert.match(c.error, /exited/);
    assert.match(await c.callTool('notes_list', {}), /no notes/);
    assert.equal(c.status, 'ready');
  } finally { c.close(); }
});

test('mcp stdio: a command that cannot start is an error, not a crash', async () => {
  const c = new McpClient(demoCfg({ command: '/definitely/not/a/binary' }));
  await assert.rejects(c.connect(), /Could not start|exited/);
  assert.equal(c.status, 'error');
});

// ---------------------------------------------------------------- Streamable HTTP
test('mcp http: JSON and SSE replies, session id, auth header', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.method === 'DELETE') { seen.push({ method: 'DELETE', session: req.headers['mcp-session-id'] }); return res.end(); }
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, auth: req.headers.authorization, session: req.headers['mcp-session-id'], accept: req.headers.accept });
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-test', version: '2' } } }));
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'hello', description: 'Say hello', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] } }));
      }
      // tools/call answers over SSE, with a server notification first
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `hello ${msg.params.arguments.name}` }] } })}\n\n`);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const c = new McpClient({ name: 'web', transport: 'http', url: `http://127.0.0.1:${srv.address().port}/mcp`, headers: { Authorization: 'Bearer t' }, timeoutMs: 3000 });
  try {
    await c.connect();
    assert.equal(c.describe().server, 'http-test 2');
    assert.equal(await c.callTool('hello', { name: 'Ada' }), 'hello Ada');
    assert.ok(seen.every((s) => s.method === 'DELETE' || s.auth === 'Bearer t'));
    assert.equal(seen.find((s) => s.method === 'tools/call').session, 'sess-1', 'session id echoed after initialize');
    assert.match(seen[0].accept, /text\/event-stream/);
  } finally { c.close(); await new Promise((r) => setTimeout(r, 30)); srv.close(); }
  assert.ok(seen.some((s) => s.method === 'DELETE' && s.session === 'sess-1'), 'session closed');
});

// ---------------------------------------------------------------- registry + engine
async function managerWithDemo() {
  const dir = await tmp();
  const file = path.join(dir, 'mcp.json');
  await fs.writeFile(file, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [DEMO], env: { DEMO_TEST_TOOLS: '1' } } } }));
  const ws = await tmp();
  const registry = createTools({ workspaceDir: ws });
  const mgr = new McpManager({ registry, configFile: file });
  await mgr.start({ waitMs: 5000 });
  return { mgr, registry, ws, file };
}

test('mcp manager: tools join the registry with risk from annotations; reload replaces them', async () => {
  const { mgr, registry, file } = await managerWithDemo();
  try {
    const st = mgr.status();
    assert.equal(st.servers[0].status, 'ready');
    assert.equal(registry.get('mcp__demo__text_stats').risk, 'read');
    assert.equal(registry.get('mcp__demo__notes_add').risk, 'write', 'not read-only → write → defaults to ask in the UI');
    assert.equal(registry.get('mcp__demo__fail').risk, 'write', 'no annotations → treated as write');
    assert.ok(registry.has('calculator'), 'built-ins untouched');
    await fs.writeFile(file, JSON.stringify({ mcpServers: {} }));
    await mgr.start();
    assert.ok(![...registry.keys()].some((k) => k.startsWith('mcp__')), 'reload removed MCP tools');
    assert.ok(registry.has('calculator'));
  } finally { mgr.closeAll(); }
});

function agentWf(tools, extra = {}) {
  return {
    id: 'wf_mcp', name: 'mcp', settings: { onError: 'stop', ...extra }, seedMemory: {},
    nodes: [
      { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} },
      { id: 'a', type: 'agent', name: 'Agent', x: 0, y: 0, config: { model: 'scripted', systemPrompt: '', prompt: '{{inputs}}', tools, permissions: { maxToolCalls: 4 }, memory: {} } },
      { id: 'out', type: 'output', name: 'Out', x: 0, y: 0, config: { template: '{{inputs}}' } },
    ],
    edges: [{ id: 'e1', from: 'in', fromPort: 'out', to: 'a' }, { id: 'e2', from: 'a', fromPort: 'out', to: 'out' }],
  };
}
/** model that calls the given tools once each (in order), then answers with the last tool result. */
function caller(calls) {
  const seen = [];
  let i = 0;
  return {
    seen,
    provider: {
      label: 'caller', available: () => true,
      async complete({ messages, tools }) {
        seen.push({ tools: tools.map((t) => t.name), last: messages.at(-1) });
        if (i < calls.length) { const [name, input] = calls[i++]; return { content: [{ type: 'tool_use', id: `t${i}`, name, input }], stopReason: 'tool_use', usage: { input: 1, output: 1 } }; }
        const last = messages.at(-1).content[0];
        return { content: [{ type: 'text', text: `final: ${String(last.content).slice(0, 80)}` }], stopReason: 'end_turn', usage: { input: 1, output: 1 } };
      },
    },
  };
}

test('mcp + engine: granted MCP tools run through the normal pipeline; ungranted ones are denied', async () => {
  const { mgr, registry, ws } = await managerWithDemo();
  try {
    const { provider, seen } = caller([['mcp__demo__text_stats', { text: 'a b c.' }], ['mcp__demo__notes_add', { note: 'x' }]]);
    const r = new Run({ workflow: agentWf([{ name: 'mcp__demo__text_stats', approval: false }]), input: 'go', tools: registry, workspaceDir: ws, providerFor: () => provider });
    r.start();
    await r.done;
    assert.equal(r.status, 'completed', r.error);
    assert.deepEqual(seen[0].tools, ['mcp__demo__text_stats'], 'model only sees granted tools');
    const call = r.events.find((e) => e.type === 'tool.call');
    assert.equal(call.data.tool, 'mcp__demo__text_stats');
    assert.match(r.events.find((e) => e.type === 'tool.result').data.output, /words: 3/);
    const denied = r.events.find((e) => e.type === 'permission.denied');
    assert.equal(denied.data.tool, 'mcp__demo__notes_add');
  } finally { mgr.closeAll(); }
});

test('mcp + engine: approvals, tool errors and result clipping apply to MCP tools', async () => {
  const { mgr, registry, ws } = await managerWithDemo();
  try {
    const { provider, seen } = caller([['mcp__demo__notes_add', { note: 'hello' }], ['mcp__demo__fail', {}], ['mcp__demo__big', { n: 40_000 }]]);
    const r = new Run({
      workflow: agentWf([{ name: 'mcp__demo__notes_add', approval: true }, { name: 'mcp__demo__fail', approval: false }, { name: 'mcp__demo__big', approval: false }]),
      input: 'go', tools: registry, workspaceDir: ws, providerFor: () => provider,
    });
    r.start();
    while (!r.pendingApprovals().length) await new Promise((res) => setTimeout(res, 5));
    assert.equal(r.pendingApprovals()[0].tool, 'mcp__demo__notes_add');
    r.resolveApproval(r.pendingApprovals()[0].approvalId, true);
    await r.done;
    assert.equal(r.status, 'completed', r.error);
    const results = r.events.filter((e) => e.type === 'tool.result');
    assert.deepEqual(results.map((e) => e.data.ok), [true, false, true]);
    assert.match(results[1].data.error, /always fails/);
    assert.equal(results[2].data.clippedForModel, 40_000 - TOOL_RESULT_LIMIT);
    const sentBack = seen[3].last.content[0].content;
    assert.ok(sentBack.length < TOOL_RESULT_LIMIT + 200);
  } finally { mgr.closeAll(); }
});

test('mcp + engine: a granted tool whose server is gone is reported, not silently dropped', async () => {
  const ws = await tmp();
  const { provider } = caller([]);
  const r = new Run({ workflow: agentWf([{ name: 'mcp__ghost__do_it', approval: false }]), input: 'go', tools: createTools({ workspaceDir: ws }), workspaceDir: ws, providerFor: () => provider });
  r.start();
  await r.done;
  assert.equal(r.status, 'completed');
  const ev = r.events.find((e) => e.type === 'tool.unavailable');
  assert.equal(ev.data.tool, 'mcp__ghost__do_it');
  assert.match(r.warnings[0].message, /not available/);
  const v = validateWorkflow(agentWf([{ name: 'mcp__ghost__do_it' }]), { toolAvailable: () => false });
  assert.ok(v.warnings.some((w) => /MCP server is not connected/.test(w.message)));
});
