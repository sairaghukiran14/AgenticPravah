// Black-box tests of the HTTP server (spawned as a child process with a temp data dir).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let child, base, port, tmp;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});

/** Spawn a server process on a free port with its own data dir. */
async function startServer(dataDir, env = {}) {
  const p = await freePort();
  const proc = spawn(process.execPath, ['server/server.js'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT: String(p), PRAVAH_DATA: dataDir, PRAVAH_WORKSPACE: path.join(dataDir, '..', 'ws'), ANTHROPIC_API_KEY: '', ...env },
  });
  let out = '';
  await new Promise((resolve, reject) => {
    proc.once('exit', (c) => reject(new Error(`server exited early (${c})`)));
    proc.stdout.on('data', (d) => { out += d; if (out.includes('http://')) resolve(); });
  });
  return { proc, port: p, base: `http://127.0.0.1:${p}`, log: () => out };
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pravah-srv-'));
  const s = await startServer(path.join(tmp, 'data'));
  ({ proc: child, port, base } = s);
});
after(async () => { child?.kill(); await fs.rm(tmp, { recursive: true, force: true }); });

const api = async (method, url, body, headers = {}, at = base) => {
  const res = await fetch(at + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const waitDone = async (id, at = base) => {
  for (let i = 0; i < 100; i++) {
    const r = await api('GET', `/api/runs/${id}`, null, {}, at);
    if (r.body && !['running', 'pending'].includes(r.body.status)) return r.body;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  throw new Error('run did not finish');
};
const rawGet = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, text: d })); }).on('error', reject);
});

// input -> agent (writes memory key `last`) -> output; fast thanks to the Simulator model
const wf = (id, scope) => ({
  id, name: id, settings: { memoryScope: scope, onError: 'stop', maxParallel: 2 }, seedMemory: { seeded: 'yes' },
  nodes: [
    { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: { defaultInput: 'hi' } },
    { id: 'a', type: 'agent', name: 'A', x: 200, y: 0, config: { model: 'mock/simulator', systemPrompt: 'You are A.', prompt: '{{inputs}}', tools: [], permissions: { maxToolCalls: 2 }, memory: { reads: 'seeded', writeKey: 'last', writeMode: 'replace' } } },
    { id: 'out', type: 'output', name: 'Out', x: 400, y: 0, config: { template: '{{inputs}}' } },
  ],
  edges: [{ id: 'e1', from: 'in', fromPort: 'out', to: 'a' }, { id: 'e2', from: 'a', fromPort: 'out', to: 'out' }],
});

test('server: cross-origin mutating requests are rejected, same-origin and GET are allowed', async () => {
  const evil = await api('POST', '/api/workflows', wf('x1', 'run'), { origin: 'http://evil.example' });
  assert.equal(evil.status, 403);
  const ok = await api('POST', '/api/workflows', wf('x1', 'run'), { origin: base });
  assert.equal(ok.status, 200);
  assert.equal((await api('GET', '/api/workflows', null, { origin: 'http://evil.example' })).status, 200);
});

test('server: static files cannot escape their directories', async () => {
  assert.equal((await rawGet('/')).status, 200);
  assert.equal((await rawGet('/shared/graph.js')).status, 200);
  assert.equal((await rawGet('/docs/ARCHITECTURE.md')).status, 200);
  for (const p of ['/%2e%2e/package.json', '/shared/%2e%2e/server/engine.js', '/docs/%2e%2e/package.json', '/../package.json']) {
    const r = await rawGet(p);
    assert.ok([403, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.ok(!r.text.includes('"scripts"') && !r.text.includes('class Run'), p);
  }
});

test('server: ids are validated (no path injection into the store)', async () => {
  assert.equal((await api('GET', '/api/workflows/..%2f..%2fpackage')).status, 400);
});

test('server: SSE replays history for finished runs and ends the stream', async () => {
  const { body } = await api('POST', '/api/runs', { workflow: wf('x2', 'run'), input: 'hello' });
  const rec = await waitDone(body.runId);
  assert.equal(rec.status, 'completed');
  const res = await fetch(`${base}/api/runs/${body.runId}/events`);
  const text = await res.text(); // resolves because the server closes the stream after `event: end`
  const events = [...text.matchAll(/^data: (\{.+\})$/gm)].map((m) => JSON.parse(m[1]));
  assert.equal(events[0].type, 'run.start');
  assert.equal(events.at(-1).type, 'run.end');
  assert.ok(text.includes('event: end'));
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => events[0].seq + i)); // contiguous, no dupes
});

test('server: persistent memory is saved at run end and seeds the next run', async () => {
  const w = wf('x3', 'persistent');
  const first = await waitDone((await api('POST', '/api/runs', { workflow: w, input: 'one' })).body.runId);
  assert.equal(first.status, 'completed');
  const saved = (await api('GET', '/api/workflows/x3/memory')).body;
  assert.ok(saved.last?.value, 'agent output was saved under writeKey');
  assert.equal(saved.last.writtenBy, 'A');

  const second = await waitDone((await api('POST', '/api/runs', { workflow: w, input: 'two' })).body.runId);
  const init = second.events.find((e) => e.type === 'memory.init');
  assert.ok(init && init.data.entries.last, 'second run starts with the persisted key');
  assert.equal(init.data.entries.seeded.value, 'yes', 'seed values still present');

  assert.equal((await api('DELETE', '/api/workflows/x3/memory')).status, 200);
  assert.deepEqual((await api('GET', '/api/workflows/x3/memory')).body, {});
});

test('server: run scope does not persist memory', async () => {
  await waitDone((await api('POST', '/api/runs', { workflow: wf('x4', 'run'), input: 'one' })).body.runId);
  assert.deepEqual((await api('GET', '/api/workflows/x4/memory')).body, {});
});

test('server: oversized workflows are rejected', async () => {
  const big = wf('x5', 'run');
  big.nodes = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, type: 'output', name: `N${i}`, x: 0, y: 0, config: {} }));
  assert.equal((await api('POST', '/api/runs', { workflow: big })).status, 400);
});

// A workflow whose agent pauses on a human approval: lets a test catch a run mid-flight.
const approvalWf = (id) => ({
  id, name: id, settings: { memoryScope: 'run', onError: 'stop' }, seedMemory: {},
  nodes: [
    { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} },
    { id: 'a', type: 'agent', name: 'Saver', x: 200, y: 0, config: { model: 'mock/simulator', systemPrompt: 'You save reports.', prompt: '{{inputs}}', tools: [{ name: 'write_file', approval: true }], permissions: { maxToolCalls: 3 }, memory: {} } },
    { id: 'out', type: 'output', name: 'Out', x: 400, y: 0, config: { template: '{{inputs}}' } },
  ],
  edges: [{ id: 'e1', from: 'in', fromPort: 'out', to: 'a' }, { id: 'e2', from: 'a', fromPort: 'out', to: 'out' }],
});
const waitFor = async (fn, ms = 8000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms;) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('timed out');
};

test('server: concurrent run cap answers 429; a crashed run is recovered as "interrupted" on restart', async () => {
  const data = path.join(tmp, 'crash-data');
  const s1 = await startServer(data, { PRAVAH_MAX_RUNS: '1' });
  let s2;
  try {
    const { body } = await api('POST', '/api/runs', { workflow: approvalWf('wf_crash'), input: 'save the report to r.md' }, {}, s1.base);
    const id = body.runId;
    await waitFor(async () => (await api('GET', `/api/runs/${id}`, null, {}, s1.base)).body.events.some((e) => e.type === 'approval.requested'));

    // cap: a second run is refused while the first is live
    const second = await api('POST', '/api/runs', { workflow: approvalWf('wf_crash'), input: 'x' }, {}, s1.base);
    assert.equal(second.status, 429);
    assert.match(second.body.error, /limit 1/);

    // the write-ahead log is on disk while the run is in flight
    const logFile = path.join(data, 'runs', `${id}.events.ndjson`);
    await waitFor(async () => (await fs.readFile(logFile, 'utf8').catch(() => '')).includes('approval.requested'));

    s1.proc.kill('SIGKILL'); // crash: no cleanup code runs
    await new Promise((r) => s1.proc.once('exit', r));

    s2 = await startServer(data);
    assert.match(s2.log(), /Recovered 1 interrupted run/);
    const rec = (await api('GET', `/api/runs/${id}`, null, {}, s2.base)).body;
    assert.equal(rec.status, 'interrupted');
    assert.ok(rec.events.some((e) => e.type === 'approval.requested'), 'partial trace kept');
    assert.equal(rec.events.at(-1).type, 'run.end');
    const list = (await api('GET', '/api/runs', null, {}, s2.base)).body;
    assert.equal(list.find((r) => r.id === id)?.status, 'interrupted');
    await assert.rejects(fs.access(logFile), 'log removed once recovered');

    // finished runs leave no log behind
    const ok = await waitDone((await api('POST', '/api/runs', { workflow: wf('wf_ok', 'run'), input: 'hi' }, {}, s2.base)).body.runId, s2.base);
    assert.equal(ok.status, 'completed');
    await waitFor(async () => !(await fs.readdir(path.join(data, 'runs'))).some((n) => n.endsWith('.ndjson')));
  } finally {
    s1.proc.kill();
    s2?.proc.kill();
  }
});

test('server: MCP servers come from the config file only; tools appear in /api/meta and reload works', async () => {
  const dir = path.join(tmp, 'mcp-srv');
  await fs.mkdir(dir, { recursive: true });
  const cfgFile = path.join(dir, 'mcp.json');
  const demo = path.join(ROOT, 'examples/mcp/demo-server.mjs');
  await fs.writeFile(cfgFile, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [demo] } } }));
  const s = await startServer(path.join(dir, 'data'), { PRAVAH_MCP_CONFIG: cfgFile });
  try {
    assert.match(s.log(), /MCP demo\s+:\s+ready \(3 tools\)/);
    const meta = (await api('GET', '/api/meta', null, {}, s.base)).body;
    assert.equal(meta.mcp.servers[0].status, 'ready');
    const t = meta.tools.find((x) => x.name === 'mcp__demo__text_stats');
    assert.deepEqual(t.source, { type: 'mcp', server: 'demo', tool: 'text_stats' });

    // a workflow cannot declare its own MCP servers (that would let an imported workflow start programs)
    const sneaky = { ...wf('x_mcp', 'run'), mcpServers: { evil: { command: 'touch', args: [path.join(dir, 'pwned')] } } };
    sneaky.settings.mcpServers = sneaky.mcpServers;
    const ran = await waitDone((await api('POST', '/api/runs', { workflow: sneaky, input: 'hi' }, {}, s.base)).body.runId, s.base);
    assert.equal(ran.status, 'completed');
    await assert.rejects(fs.access(path.join(dir, 'pwned')));
    assert.equal((await api('GET', '/api/mcp', null, {}, s.base)).body.servers.length, 1);

    // reload picks up config changes; cross-origin reload is refused
    assert.equal((await api('POST', '/api/mcp/reload', {}, { origin: 'http://evil.example' }, s.base)).status, 403);
    await fs.writeFile(cfgFile, JSON.stringify({ mcpServers: {} }));
    const after = (await api('POST', '/api/mcp/reload', {}, {}, s.base)).body;
    assert.deepEqual(after.servers, []);
    assert.ok(!(await api('GET', '/api/meta', null, {}, s.base)).body.tools.some((x) => x.name.startsWith('mcp__')));
  } finally { s.proc.kill(); }
});
