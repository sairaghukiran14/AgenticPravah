// Reliability guards: truncated answers (G2), per-run token budget (G5), tool-result clipping (G7)
// and the write-ahead run log used for crash recovery (G1).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Run, TOOL_RESULT_LIMIT } from '../server/engine.js';
import { createTools } from '../server/tools.js';
import { providerFor as realProviderFor } from '../server/providers.js';
import { RunLog, parseLog, recordFromLog, recoverInterruptedRuns } from '../server/runlog.js';
import { Store } from '../server/store.js';

const tmp = (p) => fs.mkdtemp(path.join(os.tmpdir(), p));
const agent = (id, name, cfg = {}) => ({ id, type: 'agent', name, x: 0, y: 0, config: { model: 'scripted', systemPrompt: name, prompt: '{{inputs}}', tools: [], permissions: {}, memory: {}, ...cfg } });
const chain = (agents, settings = {}) => {
  const nodes = [{ id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} }, ...agents, { id: 'out', type: 'output', name: 'Out', x: 0, y: 0, config: { template: '{{inputs}}' } }];
  const edges = nodes.slice(1).map((n, i) => ({ id: `e${i}`, from: nodes[i].id, fromPort: 'out', to: n.id }));
  return { id: 'wf_h', name: 'h', settings: { onError: 'stop', maxParallel: 4, ...settings }, seedMemory: {}, nodes, edges };
};
async function go(wf, provider, extra = {}) {
  const workspaceDir = extra.workspaceDir || (await tmp('pravah-h-'));
  const r = new Run({ workflow: wf, input: 'go', tools: createTools({ workspaceDir }), workspaceDir, providerFor: () => provider, ...extra });
  r.start();
  await r.done;
  return r;
}
/** Provider that replays a list of responses (last one repeats) and records requests. */
function script(responses) {
  const seen = [];
  let i = 0;
  return {
    seen,
    provider: {
      label: 'script', available: () => true,
      async complete(req) { seen.push(structuredClone({ system: req.system, messages: req.messages, maxTokens: req.maxTokens })); return responses[Math.min(i++, responses.length - 1)]; },
    },
  };
}
const text = (t, stopReason = 'end_turn', usage = { input: 10, output: 10 }) => ({ content: [{ type: 'text', text: t }], stopReason, usage });
const types = (r) => r.events.map((e) => e.type);

// ---------------------------------------------------------------- G2: truncation
test('truncation: a cut-off answer is kept, flagged on the node and surfaced as a run warning', async () => {
  const { provider } = script([text('half an ans', 'max_tokens')]);
  const r = await go(chain([agent('a', 'Writer', { maxTokens: 50 })]), provider);
  assert.equal(r.status, 'completed');
  assert.equal(r.nodeStates.a.output, 'half an ans');
  assert.equal(r.nodeStates.a.truncated, true);
  const ev = r.events.find((e) => e.type === 'llm.truncated');
  assert.equal(ev.data.maxTokens, 50);
  assert.equal(r.events.find((e) => e.type === 'node.end' && e.nodeId === 'a').data.truncated, true);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0].message, /cut off at the 50-token limit/);
  assert.equal(r.events.at(-1).data.warnings.length, 1);
});

test('truncation: with onTruncation=fail the node fails and the run stops', async () => {
  const { provider } = script([text('half', 'max_tokens')]);
  const r = await go(chain([agent('a', 'Writer'), agent('b', 'Next')], { onTruncation: 'fail' }), provider);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /Writer: The answer was cut off/);
  assert.equal(r.nodeStates.b.status, 'skipped');
});

test('truncation: a tool call cut off mid-way is never executed', async () => {
  const ws = await tmp('pravah-h-');
  const cutTool = { content: [{ type: 'text', text: 'Saving…' }, { type: 'tool_use', id: 't1', name: 'write_file', input: { path: 'x.md' } }], stopReason: 'max_tokens', usage: { input: 5, output: 5 } };
  const { provider, seen } = script([cutTool, text('should not be asked')]);
  const r = await go(chain([agent('a', 'Coder', { tools: [{ name: 'write_file', approval: false }] })]), provider, { workspaceDir: ws });
  assert.equal(r.status, 'completed');
  assert.ok(!types(r).includes('tool.call'), 'no tool executed');
  assert.deepEqual(r.events.find((e) => e.type === 'llm.truncated').data.droppedToolCalls, ['write_file']);
  assert.equal(seen.length, 1, 'no follow-up model call');
  await assert.rejects(fs.access(path.join(ws, 'x.md')));
});

test('simulator: honours max tokens like a real model', async () => {
  const sim = realProviderFor('mock/simulator');
  const resp = await sim.complete({ model: 'mock/simulator', system: 'You are a writer.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Write a long essay about observability' }] }], maxTokens: 8 });
  assert.equal(resp.stopReason, 'max_tokens');
  assert.ok(resp.content[0].text.length <= 32);
});

// ---------------------------------------------------------------- G5: budget
test('budget: the run stops as soon as the token budget is exceeded, even with onError=continue', async () => {
  const { provider, seen } = script([text('ok', 'end_turn', { input: 100, output: 50 })]);
  const wf = chain([agent('a', 'A'), agent('b', 'B'), agent('c', 'C')], { maxRunTokens: 250, onError: 'continue' });
  const r = await go(wf, provider);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /Token budget exceeded: 300 of 250 tokens used/);
  assert.equal(seen.length, 2, 'the third agent never called the model');
  assert.equal(r.nodeStates.c.status, 'skipped');
  assert.deepEqual(r.usage, { input: 200, output: 100 }, 'usage includes the call that crossed the budget');
  const ev = r.events.find((e) => e.type === 'budget.exceeded');
  assert.deepEqual(ev.data, { used: 300, budget: 250 });
  assert.equal(r.events.at(-1).data.status, 'failed');
});

test('budget: no limit when unset; run usage equals the sum of every model call', async () => {
  const { provider } = script([text('ok', 'end_turn', { input: 7, output: 3 })]);
  const r = await go(chain([agent('a', 'A'), agent('b', 'B')]), provider);
  assert.equal(r.status, 'completed');
  assert.deepEqual(r.usage, { input: 14, output: 6 });
  const sum = r.events.filter((e) => e.type === 'llm.response').reduce((a, e) => a + e.data.usage.input + e.data.usage.output, 0);
  assert.equal(sum, 20);
});

// ---------------------------------------------------------------- G7: tool-result clipping
test('tools: large tool results are clipped before they reach the model, and the trace says so', async () => {
  const ws = await tmp('pravah-h-');
  await fs.writeFile(path.join(ws, 'big.txt'), 'x'.repeat(50_000));
  const read = { content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'big.txt' } }], stopReason: 'tool_use', usage: { input: 1, output: 1 } };
  const { provider, seen } = script([read, text('done')]);
  const r = await go(chain([agent('a', 'Reader', { tools: [{ name: 'read_file', approval: false }] })]), provider, { workspaceDir: ws });
  assert.equal(r.status, 'completed');
  const result = seen[1].messages.at(-1).content[0].content;
  assert.ok(result.length < TOOL_RESULT_LIMIT + 200, `model got ${result.length} chars`);
  assert.match(result, /34000 more characters not shown/);
  const ev = r.events.find((e) => e.type === 'tool.result');
  assert.equal(ev.data.chars, 50_000);
  assert.equal(ev.data.clippedForModel, 50_000 - TOOL_RESULT_LIMIT);
});

// ---------------------------------------------------------------- G1: write-ahead log
test('run log: an unfinished log becomes an "interrupted" record with the partial trace', () => {
  const header = { kind: 'header', id: 'run_x', workflowId: 'wf', workflowName: 'W', input: 'hi', startedAt: '2026-12-07T10:00:00.000Z', workflow: { id: 'wf' } };
  const evs = [
    { seq: 0, type: 'run.start', t: 0, data: { workflowId: 'wf', input: 'hi' } },
    { seq: 1, type: 'node.start', t: 1, nodeId: 'a', nodeName: 'A', nodeType: 'agent', data: { iteration: 1 } },
    { seq: 2, type: 'llm.response', t: 5, nodeId: 'a', data: { usage: { input: 3, output: 4 } } },
    { seq: 3, type: 'memory.write', t: 6, nodeId: 'a', nodeName: 'A', data: { key: 'k', value: 'v', version: 1 } },
  ];
  const text = [header, ...evs].map((o) => JSON.stringify(o)).join('\n') + '\n{"seq":4,"type":"node.e'; // torn last line
  const parsed = parseLog(text);
  assert.equal(parsed.events.length, 4);
  const rec = recordFromLog(parsed);
  assert.equal(rec.status, 'interrupted');
  assert.equal(rec.nodeStates.a.status, 'interrupted');
  assert.deepEqual(rec.usage, { input: 3, output: 4 });
  assert.equal(rec.memory.k.value, 'v');
  assert.equal(rec.events.at(-1).type, 'run.end');
  assert.equal(rec.events.at(-1).seq, 4);
  assert.equal(rec.events.at(-1).data.status, 'interrupted');
});

test('run log: a log that already contains run.end keeps the real outcome', () => {
  const evs = [{ seq: 0, type: 'run.start', t: 0, data: {} }, { seq: 1, type: 'run.end', t: 9, data: { status: 'completed', finalOutput: 'yay', usage: { input: 1, output: 1 } } }];
  const rec = recordFromLog({ header: { id: 'r' }, events: evs });
  assert.equal(rec.status, 'completed');
  assert.equal(rec.finalOutput, 'yay');
  assert.equal(rec.events.length, 2);
});

test('run log: written as the run goes, deleted after the final record, recovered after a crash', async () => {
  const dir = await tmp('pravah-store-');
  const store = new Store(dir);
  await store.init();
  // a run that pauses on an approval, so we can "crash" mid-run
  const wf = chain([agent('a', 'Coder', { tools: [{ name: 'write_file', approval: true }] })]);
  const use = { content: [{ type: 'tool_use', id: 't1', name: 'write_file', input: { path: 'f.md', content: 'x' } }], stopReason: 'tool_use', usage: { input: 1, output: 1 } };
  const { provider } = script([use, text('saved')]);
  const ws = await tmp('pravah-h-');
  const r = new Run({ workflow: wf, input: 'go', tools: createTools({ workspaceDir: ws }), workspaceDir: ws, providerFor: () => provider });
  const log = RunLog.attach(store.paths.runs, r);
  r.start();
  while (!r.pendingApprovals().length) await new Promise((res) => setTimeout(res, 5));
  await log.chain;
  const onDisk = parseLog(await fs.readFile(log.file, 'utf8'));
  assert.equal(onDisk.header.id, r.id);
  assert.equal(onDisk.events.length, r.events.length, 'every event so far is on disk');
  assert.equal(onDisk.events.at(-1).type, 'approval.requested');

  // simulate a crash: the process is gone, only the log remains → recovery on next start
  log.unsubscribe();
  const ids = await recoverInterruptedRuns(store);
  assert.deepEqual(ids, [r.id]);
  const rec = await store.read('runs', r.id);
  assert.equal(rec.status, 'interrupted');
  assert.equal(rec.workflow.id, 'wf_h');
  assert.ok(rec.events.some((e) => e.type === 'approval.requested'));
  await assert.rejects(fs.access(log.file), 'log removed after recovery');
  r.cancel();
  await r.done;

  // a normal finish: the log is discarded once the record is written
  const { provider: p2 } = script([text('fine')]);
  const r2 = new Run({ workflow: chain([agent('a', 'A')]), input: 'go', tools: createTools({ workspaceDir: ws }), workspaceDir: ws, providerFor: () => p2 });
  const log2 = RunLog.attach(store.paths.runs, r2);
  r2.start();
  await r2.done;
  await store.write('runs', r2.id, r2.toRecord());
  await log2.discard();
  await assert.rejects(fs.access(log2.file));
  assert.deepEqual(await recoverInterruptedRuns(store), []);
});
