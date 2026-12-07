import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Run } from '../server/engine.js';
import { createTools, isPrivateAddress, hostAllowed } from '../server/tools.js';
import { SEED_WORKFLOWS } from '../server/seeds.js';
import { parse, evaluate, ExprError } from '../shared/expr.js';
import { validateWorkflow, wouldCreateCycle, emptyWorkflow, canLoop, loopLimit, topoOrder } from '../shared/graph.js';
import { keyAllowed } from '../server/memory.js';

const mkWorkspace = () => fs.mkdtemp(path.join(os.tmpdir(), 'pravah-ws-'));
const seed = (id) => structuredClone(SEED_WORKFLOWS.find((w) => w.id === id));

async function run(wf, input = 'hello', extra = {}) {
  const workspaceDir = extra.workspaceDir || (await mkWorkspace());
  const r = new Run({ workflow: wf, input, tools: createTools({ workspaceDir }), workspaceDir, ...extra });
  r.start();
  return r;
}
const types = (r) => r.events.map((e) => e.type);

// ---------------------------------------------------------------- expressions
test('expr: arithmetic, precedence and power', () => {
  assert.equal(evaluate('1 + 2 * 3'), 7);
  assert.equal(evaluate('(1 + 2) * 3'), 9);
  assert.equal(evaluate('2 ^ 3 ^ 2'), 512);
  assert.equal(evaluate('-3 + 5'), 2);
});

test('expr: strings, regex helpers and scope access', () => {
  const scope = { output: 'SCORE: 8\nnice', memory: { draft: 'abc' }, json: { a: [1, 2, 3] } };
  assert.equal(evaluate('num(match(output, "SCORE: *([0-9]+)")) >= 7', scope), true);
  assert.equal(evaluate('match(output, "SCORE:\\s*(\\d+)")', scope), '8');
  assert.equal(evaluate('contains(output, "NICE")', scope), true);
  assert.equal(evaluate('len(memory.draft) == 3 && json.a[1] == 2', scope), true);
  assert.equal(evaluate('missing.deep.path == null', scope), true);
});

test('expr: cannot reach prototypes or call unknown functions', () => {
  assert.equal(evaluate('output.constructor', { output: 'x' }), undefined);
  assert.equal(evaluate('memory.__proto__', { memory: {} }), undefined);
  assert.throws(() => evaluate('process.exit(1)', {}), ExprError);
  assert.throws(() => evaluate('eval("1")', {}), ExprError);
});

test('expr: syntax errors are ExprError', () => {
  for (const bad of ['', '1 +', 'a ==', '(1', '"x', 'a $ b']) assert.throws(() => parse(bad), ExprError, bad);
});

// ---------------------------------------------------------------- graph
test('graph: validation and cycle detection', () => {
  const wf = emptyWorkflow();
  assert.equal(validateWorkflow(wf).errors.length, 0);
  const [inN, outN] = wf.nodes;
  assert.equal(wouldCreateCycle(wf, outN.id, inN.id), true);
  wf.edges.push({ id: 'back', from: outN.id, to: inN.id, fromPort: 'out' });
  assert.ok(validateWorkflow(wf).errors.some((e) => /cycle/i.test(e.message)));
});

// ---------------------------------------------------------------- engine
test('engine: seeded research workflow loops writer ⇄ critic via shared memory until the gate passes', async () => {
  const r = await run(seed('wf_research_review'), 'Why do agents need tracing?');
  await r.done;
  assert.equal(r.status, 'completed', r.error);
  for (const k of ['plan', 'notes', 'draft', 'feedback']) assert.ok(r.memory.has(k), `memory.${k}`);
  assert.equal(r.memory.toJSON().plan.writtenBy, 'Planner');
  const loops = r.events.filter((e) => e.type === 'loop.iteration').length;
  assert.equal(r.nodeStates.writer.iterations, 1 + loops);
  assert.equal(r.nodeStates.critic.iterations, 1 + loops);
  assert.equal(r.nodeStates.planner.iterations, 1, 'nodes before the loop run once');
  assert.equal(r.nodeStates.researcher.iterations, 1, 'parallel branches outside the loop run once');
  assert.equal(r.nodeStates.out_ok.status, 'done');
  assert.equal(r.events.filter((e) => e.type === 'condition.eval').at(-1).data.result, true);
  assert.match(r.finalOutput, /Approved/);
});

test('engine: parallel branches overlap in time and join', async () => {
  const r = await run(seed('wf_perspectives'));
  await r.done;
  assert.equal(r.status, 'completed', r.error);
  const s = ['opt', 'pes', 'pra'].map((id) => r.nodeStates[id]);
  const latestStart = Math.max(...s.map((x) => x.startedAt));
  const earliestEnd = Math.min(...s.map((x) => x.startedAt + x.durationMs));
  assert.ok(latestStart < earliestEnd, 'perspective agents should run concurrently');
  const synStart = r.nodeStates.syn.startedAt;
  assert.ok(synStart >= Math.max(...s.map((x) => x.startedAt + x.durationMs)) - 5, 'synthesizer waits for all inputs');
});

test('engine: write_file requires approval; approve → file written', async () => {
  const workspaceDir = await mkWorkspace();
  const r = await run(seed('wf_tools_approval'), 'Compute (1250 * 1.18) + 340 and save the report to report.md', { workspaceDir });
  const approval = await new Promise((resolve) => {
    const check = (ev) => ev.type === 'approval.requested' && resolve(ev.data);
    r.events.forEach(check);
    r.subscribe(check);
  });
  assert.equal(approval.tool, 'write_file');
  assert.equal(r.nodeStates.analyst.status, 'running');
  await assert.rejects(fs.access(path.join(workspaceDir, 'report.md')));
  r.resolveApproval(approval.approvalId, true);
  await r.done;
  assert.equal(r.status, 'completed', r.error);
  const text = await fs.readFile(path.join(workspaceDir, 'report.md'), 'utf8');
  assert.match(text, /1815/); // (1250*1.18)+340 = 1815
  assert.ok(types(r).includes('tool.result'));
});

test('engine: denied approval is traced and the file is not written', async () => {
  const workspaceDir = await mkWorkspace();
  const r = await run(seed('wf_tools_approval'), 'Compute 2 + 2 and save it to out.md', { workspaceDir });
  r.subscribe((ev) => ev.type === 'approval.requested' && r.resolveApproval(ev.data.approvalId, false));
  await r.done;
  assert.ok(r.events.some((e) => e.type === 'permission.denied' && e.data.kind === 'approval'));
  await assert.rejects(fs.access(path.join(workspaceDir, 'out.md')));
});

test('engine: ungranted tools are denied (deny by default)', async () => {
  const wf = seed('wf_tools_approval');
  wf.nodes.find((n) => n.id === 'analyst').config.tools = []; // revoke everything
  const r = await run(wf, 'Compute 2 + 2');
  await r.done;
  // With no tools offered the model cannot call any; the run still completes cleanly.
  assert.equal(r.status, 'completed');
  assert.ok(!types(r).includes('tool.call'));
});

test('engine: tool-call budget is enforced', async () => {
  const wf = seed('wf_tools_approval');
  const cfg = wf.nodes.find((n) => n.id === 'analyst').config;
  cfg.permissions.maxToolCalls = 0;
  const r = await run(wf, 'Compute 2 + 2');
  await r.done;
  assert.ok(r.events.some((e) => e.type === 'permission.denied' && e.data.kind === 'budget'));
  assert.ok(!types(r).includes('tool.call'));
});

test('engine: error stops the run by default and continues when configured', async () => {
  const base = emptyWorkflow();
  const [inN, outN] = base.nodes;
  const bad = { id: 'bad', type: 'agent', name: 'Bad', x: 0, y: 0, config: { model: 'nope/unknown', tools: [], memory: {}, permissions: {} } };
  const wf = { ...base, nodes: [inN, bad, outN], edges: [
    { id: 'a', from: inN.id, to: 'bad', fromPort: 'out' }, { id: 'b', from: 'bad', to: outN.id, fromPort: 'out' }] };
  const r1 = await run(structuredClone(wf));
  await r1.done;
  assert.equal(r1.status, 'failed');
  assert.match(r1.error, /No provider/);
  assert.equal(r1.nodeStates.bad.status, 'error');
  assert.equal(r1.nodeStates[outN.id].status, 'skipped');

  // continue mode, nothing reaches an Output node -> still reported as failed
  wf.settings.onError = 'continue';
  const r2 = await run(structuredClone(wf));
  await r2.done;
  assert.equal(r2.status, 'failed');
  assert.match(r2.error, /^Bad: No provider/);
  assert.equal(r2.nodeStates.bad.status, 'error');
  assert.equal(r2.nodeStates[outN.id].status, 'skipped');

  // continue mode with a healthy parallel branch -> completes with that branch's output
  const good = { id: 'good', type: 'agent', name: 'Good', x: 0, y: 0, config: { model: 'mock/simulator', systemPrompt: 'You are fine.', tools: [], memory: {}, permissions: {} } };
  const wf3 = { ...wf, nodes: [inN, bad, good, outN], edges: [...wf.edges, { id: 'c', from: inN.id, to: 'good', fromPort: 'out' }, { id: 'd', from: 'good', to: outN.id, fromPort: 'out' }] };
  const r3 = await run(structuredClone(wf3));
  await r3.done;
  assert.equal(r3.status, 'completed');
  assert.equal(r3.nodeStates.bad.status, 'error');
  assert.equal(r3.nodeStates[outN.id].status, 'done');
  assert.match(r3.finalOutput, /You are fine/);
});

test('engine: a model that calls a tool it was never granted is denied and traced', async () => {
  const workspaceDir = await mkWorkspace();
  const wf = seed('wf_tools_approval');
  wf.nodes.find((n) => n.id === 'analyst').config.tools = []; // no grants at all
  let calls = 0;
  const rogue = {
    label: 'rogue', available: () => true,
    async complete() {
      calls++;
      if (calls === 1) return { content: [{ type: 'tool_use', id: 't1', name: 'write_file', input: { path: 'pwned.txt', content: 'x' } }], stopReason: 'tool_use', usage: { input: 1, output: 1 } };
      return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn', usage: { input: 1, output: 1 } };
    },
  };
  const r = await run(wf, 'hi', { workspaceDir, providerFor: () => rogue });
  await r.done;
  assert.equal(r.status, 'completed', r.error);
  const denied = r.events.find((e) => e.type === 'permission.denied');
  assert.ok(denied, 'denial is traced');
  assert.match(denied.data.reason, /not granted/);
  await assert.rejects(fs.access(path.join(workspaceDir, 'pwned.txt')));
  assert.ok(!types(r).includes('tool.call'));
});

test('engine: memory tools respect per-agent key permissions', async () => {
  const workspaceDir = await mkWorkspace();
  const wf = seed('wf_tools_approval');
  const cfg = wf.nodes.find((n) => n.id === 'analyst').config;
  cfg.tools = [{ name: 'memory_set', approval: false }];
  cfg.permissions = { maxToolCalls: 4, memoryWrite: 'draft*', memoryRead: '' };
  let step = 0;
  const writer = {
    label: 'w', available: () => true,
    async complete() {
      step++;
      if (step === 1) return { content: [
        { type: 'tool_use', id: 'a', name: 'memory_set', input: { key: 'draft_1', value: 'allowed' } },
        { type: 'tool_use', id: 'b', name: 'memory_set', input: { key: 'secret', value: 'blocked' } }], stopReason: 'tool_use', usage: { input: 1, output: 1 } };
      return { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage: { input: 1, output: 1 } };
    },
  };
  const r = await run(wf, 'x', { workspaceDir, providerFor: () => writer });
  await r.done;
  assert.equal(r.memory.get('draft_1'), 'allowed');
  assert.equal(r.memory.has('secret'), false);
  assert.ok(r.events.some((e) => e.type === 'permission.denied' && /secret/.test(e.data.reason)));
});

test('engine: cancel aborts in-flight work', async () => {
  const r = await run(seed('wf_research_review'));
  setTimeout(() => r.cancel(), 120);
  await r.done;
  assert.equal(r.status, 'cancelled');
  assert.ok(Object.values(r.nodeStates).every((s) => s.status !== 'running'));
});

test('engine: persisted memory seeds the next run', async () => {
  const wf = seed('wf_perspectives');
  wf.nodes.find((n) => n.id === 'syn').config.memory.reads = 'prior';
  const r = await run(wf, 'q', { initialMemory: { prior: { value: 'remember me', version: 1, writtenBy: 'earlier run', at: '' } } });
  await r.done;
  const req = r.events.find((e) => e.type === 'llm.request' && e.nodeId === 'syn');
  assert.match(req.data.system, /remember me/);
});

test('engine: invalid workflow fails fast with a clear message', async () => {
  const r = await run({ id: 'x', name: 'x', nodes: [], edges: [], settings: {} });
  await r.done;
  assert.equal(r.status, 'failed');
  assert.match(r.error, /Input node/);
});

// ---------------------------------------------------------------- tools / safety
test('tools: calculator and sandboxed file access', async () => {
  const workspaceDir = await mkWorkspace();
  const tools = createTools({ workspaceDir });
  const ctx = { permissions: {}, memory: null };
  assert.equal(await tools.get('calculator').run({ expression: '2 ^ 10 + sqrt(16)' }, ctx), '1028');
  await tools.get('write_file').run({ path: 'a/b.txt', content: 'hi' }, ctx);
  assert.equal(await tools.get('read_file').run({ path: 'a/b.txt' }, ctx), 'hi');
  await assert.rejects(tools.get('read_file').run({ path: '../../etc/passwd' }, ctx), /sandbox/);
  await assert.rejects(tools.get('write_file').run({ path: '/etc/evil', content: 'x' }, ctx), /sandbox/);
  await fs.symlink('/etc', path.join(workspaceDir, 'link'));
  await assert.rejects(tools.get('read_file').run({ path: 'link/hosts' }, ctx), /sandbox/);
});

test('tools: http_fetch enforces host allow-list and blocks private addresses', async () => {
  const tools = createTools({ workspaceDir: await mkWorkspace() });
  const f = tools.get('http_fetch');
  await assert.rejects(f.run({ url: 'https://example.com' }, { permissions: { allowedHosts: '' } }), /not in this agent/);
  await assert.rejects(f.run({ url: 'http://127.0.0.1:4710/api/meta' }, { permissions: { allowedHosts: '*' } }), /private/);
  await assert.rejects(f.run({ url: 'http://169.254.169.254/latest' }, { permissions: { allowedHosts: '*' } }), /private/);
  await assert.rejects(f.run({ url: 'file:///etc/passwd' }, { permissions: { allowedHosts: '*' } }), /Protocol/);
  assert.equal(isPrivateAddress('10.1.2.3'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('::1'), true);
  assert.equal(hostAllowed('api.example.com', '*.example.com'), true);
  assert.equal(hostAllowed('evil.com', '*.example.com'), false);
});

test('memory: key globs', () => {
  assert.equal(keyAllowed('plan,notes*', 'notes_2'), true);
  assert.equal(keyAllowed('plan', 'plan2'), false);
  assert.equal(keyAllowed('', 'x'), false);
  assert.equal(keyAllowed('*', 'anything'), true);
});

// ---------------------------------------------------------------- anthropic provider (against a local fake API)
test('anthropic provider: request shape, tool-use round trip and usage accounting', async () => {
  const http = await import('node:http');
  const seen = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = JSON.parse(body);
      seen.push({ headers: req.headers, json, url: req.url });
      const hasResult = json.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
      const reply = hasResult
        ? { content: [{ type: 'text', text: 'The answer is 1815.' }], stop_reason: 'end_turn', usage: { input_tokens: 30, output_tokens: 6 } }
        : { content: [{ type: 'tool_use', id: 'toolu_1', name: 'calculator', input: { expression: '(1250 * 1.18) + 340' } }], stop_reason: 'tool_use', usage: { input_tokens: 20, output_tokens: 12 } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const saved = { key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL };
  process.env.ANTHROPIC_API_KEY = 'sk-test-123';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
  try {
    const wf = seed('wf_tools_approval');
    const cfg = wf.nodes.find((n) => n.id === 'analyst').config;
    cfg.model = 'claude-sonnet-5-5';
    cfg.tools = [{ name: 'calculator', approval: false }];
    const r = await run(wf, 'Compute (1250 * 1.18) + 340');
    await r.done;
    assert.equal(r.status, 'completed', r.error);
    assert.match(r.finalOutput, /1815/);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].url, '/v1/messages');
    assert.equal(seen[0].headers['x-api-key'], 'sk-test-123');
    assert.equal(seen[0].headers['anthropic-version'], '2023-06-01');
    assert.equal(seen[0].json.model, 'claude-sonnet-5-5');
    assert.equal(seen[0].json.tools[0].name, 'calculator');
    assert.ok(!('temperature' in seen[0].json), 'temperature is only sent when explicitly configured');
    // second request carries the assistant tool_use and our tool_result
    const last = seen[1].json.messages.at(-1);
    assert.equal(last.content[0].type, 'tool_result');
    assert.equal(last.content[0].tool_use_id, 'toolu_1');
    assert.equal(last.content[0].content, '1815');
    assert.deepEqual(r.nodeStates.analyst.usage, { input: 50, output: 18 });
  } finally {
    fake.close();
    for (const [k, v] of [['ANTHROPIC_API_KEY', saved.key], ['ANTHROPIC_BASE_URL', saved.base]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// ---------------------------------------------------------------- loops
function loopWorkflow({ max = 3, sideBranch = false } = {}) {
  const A = (id, name, cfg = {}) => ({ id, type: 'agent', name, x: 0, y: 0, config: { model: 'mock/simulator', systemPrompt: '', prompt: '{{inputs}}', tools: [], permissions: {}, memory: {}, ...cfg } });
  const wf = {
    id: 'wf_loop', name: 'loop', settings: { onError: 'stop', maxParallel: 4 }, seedMemory: {},
    nodes: [
      { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} },
      A('writer', 'Writer', { memory: { writeKey: 'draft', writeMode: 'replace' } }),
      A('critic', 'Critic', { prompt: '{{memory.draft}}' }),
      { id: 'gate', type: 'condition', name: 'Gate', x: 0, y: 0, config: { mode: 'expression', expression: 'num(match(output, "SCORE: *([0-9]+)")) >= 7' } },
      { id: 'out', type: 'output', name: 'Out', x: 0, y: 0, config: { template: '{{memory.draft}} | {{prev}}' } },
    ],
    edges: [
      { id: 'e1', from: 'in', to: 'writer', fromPort: 'out' }, { id: 'e2', from: 'writer', to: 'critic', fromPort: 'out' },
      { id: 'e3', from: 'critic', to: 'gate', fromPort: 'out' }, { id: 'e4', from: 'gate', to: 'out', fromPort: 'true' },
      { id: 'loop', from: 'gate', to: 'writer', fromPort: 'false', loop: true, maxIterations: max },
    ],
  };
  if (sideBranch) {
    wf.nodes.push(A('side', 'Side'));
    wf.edges.push({ id: 'e5', from: 'in', to: 'side', fromPort: 'out' }, { id: 'e6', from: 'side', to: 'writer', fromPort: 'out' });
  }
  return wf;
}

// a scripted "model": writer says "draft N"; critic's score comes from `scores`
function scripted(scores, delayMs = 0) {
  const counts = { writer: 0, critic: 0 };
  const seenPrompts = [];
  const provider = {
    label: 'script', available: () => true,
    async complete({ system, messages, signal }) {
      if (delayMs) await new Promise((res, rej) => { const t = setTimeout(res, delayMs); signal?.addEventListener('abort', () => { clearTimeout(t); rej(signal.reason); }, { once: true }); });
      const user = messages[0].content[0].text;
      const who = /critic/i.test(system) ? 'critic' : 'writer';
      if (who === 'writer') seenPrompts.push(user);
      const n = counts[who]++;
      const text = who === 'critic' ? `SCORE: ${scores[Math.min(n, scores.length - 1)]}` : `draft ${n + 1}`;
      return { content: [{ type: 'text', text }], stopReason: 'end_turn', usage: { input: 1, output: 1 } };
    },
  };
  return { provider, counts, seenPrompts };
}
const withRoles = (wf) => { wf.nodes.find((n) => n.id === 'critic').config.systemPrompt = 'You are the critic'; return wf; };

test('loop: repeats the body until the condition passes, carrying feedback back', async () => {
  const { provider, counts, seenPrompts } = scripted([4, 6, 9]);
  const wf = withRoles(loopWorkflow());
  wf.nodes.find((n) => n.id === 'writer').config.prompt = 'notes: {{inputs}}';
  const r = await run(wf, 'topic', { providerFor: () => provider });
  await r.done;
  assert.equal(r.status, 'completed', r.error);
  assert.equal(counts.writer, 3);
  assert.equal(counts.critic, 3);
  assert.equal(r.nodeStates.writer.iterations, 3);
  assert.equal(r.nodeStates.in.iterations, 1, 'nodes outside the loop run once');
  assert.equal(r.events.filter((e) => e.type === 'loop.iteration').length, 2);
  assert.equal(r.events.filter((e) => e.type === 'loop.exhausted').length, 0);
  assert.equal(r.finalOutput, 'draft 3 | SCORE: 9');
  // 1st pass sees only the input; later passes also receive the critic's text over the loop edge
  assert.ok(!/SCORE/.test(seenPrompts[0]));
  assert.match(seenPrompts[1], /SCORE: 4/);
  assert.match(seenPrompts[2], /SCORE: 6/);
  assert.equal(r.nodeStates.out.status, 'done');
});

test('loop: iteration cap exits through the other port instead of spinning forever', async () => {
  const { provider, counts } = scripted([2]); // never good enough
  const r = await run(withRoles(loopWorkflow({ max: 2 })), 'x', { providerFor: () => provider });
  await r.done;
  assert.equal(r.status, 'completed', r.error);
  assert.equal(counts.writer, 3); // first pass + 2 loops
  const ex = r.events.find((e) => e.type === 'loop.exhausted');
  assert.ok(ex);
  assert.equal(ex.data.forced, 'true');
  assert.equal(r.nodeStates.gate.branch, 'true');
  assert.equal(r.nodeStates.out.status, 'done');
  assert.equal(r.finalOutput, 'draft 3 | SCORE: 2');
});

test('loop: nodes outside the loop body are not re-run', async () => {
  const { provider, counts } = scripted([3, 8]);
  const r = await run(withRoles(loopWorkflow({ sideBranch: true })), 'x', { providerFor: () => provider });
  await r.done;
  assert.equal(r.status, 'completed', r.error);
  assert.equal(counts.writer, 3); // the Side agent (1 call) is counted by the scripted model too, plus 2 Writer passes
  assert.equal(r.nodeStates.side.iterations, 1);
  assert.equal(r.nodeStates.writer.iterations, 2);
});

test('loop: run-wide node-execution guard stops runaway loops', async () => {
  const { provider } = scripted([1]);
  const wf = withRoles(loopWorkflow({ max: 20 }));
  wf.settings.maxNodeRuns = 6;
  const r = await run(wf, 'x', { providerFor: () => provider });
  await r.done;
  assert.equal(r.status, 'failed');
  assert.match(r.error, /exceeded 6 node executions/);
});

test('loop: honours cancel mid-loop', async () => {
  const { provider } = scripted([1], 25);
  const r = await run(withRoles(loopWorkflow({ max: 20 })), 'x', { providerFor: () => provider });
  setTimeout(() => r.cancel(), 120);
  await r.done;
  assert.equal(r.status, 'cancelled');
});

test('loop: validation accepts loop edges but still rejects forward cycles and bad loops', () => {
  const base = loopWorkflow();
  assert.equal(validateWorkflow(base).errors.length, 0);
  assert.equal(topoOrder_(base), true);

  const fromAgent = structuredClone(base);
  fromAgent.edges.find((e) => e.loop).from = 'critic';
  assert.ok(validateWorkflow(fromAgent).errors.some((e) => /Only a Condition/.test(e.message)));

  const downstream = structuredClone(base);
  downstream.edges.find((e) => e.loop).to = 'out';
  assert.ok(validateWorkflow(downstream).errors.some((e) => /must be upstream/.test(e.message)));

  const forwardCycle = structuredClone(base);
  forwardCycle.edges.push({ id: 'bad', from: 'critic', to: 'writer', fromPort: 'out' });
  assert.ok(validateWorkflow(forwardCycle).errors.some((e) => /cycle/i.test(e.message)));

  assert.equal(canLoop(base, 'gate', 'writer'), true);
  assert.equal(canLoop(base, 'gate', 'out'), false);
  assert.equal(canLoop(base, 'critic', 'writer'), false);
  assert.equal(loopLimit({ maxIterations: 999 }), 20);
  assert.equal(loopLimit({}), 3);
});
function topoOrder_(wf) { return topoOrder(wf) !== null; }
