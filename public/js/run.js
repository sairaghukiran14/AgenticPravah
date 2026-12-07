// Run controller: starts runs, streams trace events over SSE and reduces them into UI state.
import * as api from './api.js';
import { state, emit } from './store.js';
import { toast } from './util.js';

export function newRunState(id, wf, input) {
  return {
    id, workflowId: wf.id, status: 'running', live: true, input, events: [], nodeStates: {}, memory: {}, spans: [], loops: {},
    outputs: [], usage: { input: 0, output: 0 }, approvals: [], warnings: [], budget: null, durationMs: null, error: null, finalOutput: null,
  };
}

const openSpan = (run, id) => [...run.spans].reverse().find((s) => s.id === id && (s.status === 'running' || s.status === 'waiting'));
function closeSpan(run, id, status, durationMs) {
  const sp = openSpan(run, id);
  if (sp) { sp.status = status; if (durationMs != null) sp.durationMs = durationMs; }
}
function setOpenSpan(run, id, status) { const sp = openSpan(run, id); if (sp) sp.status = status; }

/** Fold one trace event into the run state (used live and when replaying history). */
export function reduce(run, ev) {
  run.events.push(ev);
  const d = ev.data || {};
  const ns = () => {
    const s = (run.nodeStates[ev.nodeId] ||= { status: 'pending' });
    if (ev.nodeName) s.name = ev.nodeName;
    return s;
  };
  switch (ev.type) {
    case 'memory.init':
      for (const [k, e] of Object.entries(d.entries || {})) run.memory[k] = { ...e };
      break;
    case 'node.start':
      Object.assign(ns(), { status: 'running', startedAt: ev.t, iterations: d.iteration || 1 });
      run.spans.push({ id: ev.nodeId, name: ev.nodeName, iteration: d.iteration || 1, startedAt: ev.t, durationMs: null, status: 'running' });
      break;
    case 'node.end':
      Object.assign(ns(), { status: 'done', output: d.output, durationMs: d.durationMs, usage: d.usage, branch: d.branch, truncated: !!d.truncated });
      closeSpan(run, ev.nodeId, 'done', d.durationMs);
      break;
    case 'node.skip': ns().status = 'skipped'; break;
    case 'node.error': Object.assign(ns(), { status: 'error', error: d.error }); closeSpan(run, ev.nodeId, 'error'); break;
    case 'loop.iteration':
      run.loops[d.edgeId] = d.iteration;
      // the loop body (and everything downstream of the condition) starts over
      for (const id of d.resetIds) {
        const prev = run.nodeStates[id] || {};
        run.nodeStates[id] = { status: 'pending', name: prev.name, iterations: prev.iterations || 0 };
      }
      break;
    case 'loop.exhausted': ns().branch = d.forced; break;
    case 'llm.truncated': ns().truncated = true; break;
    case 'budget.exceeded': run.budget = { used: d.used, budget: d.budget }; break;
    case 'llm.response':
      // live token counter (run.end carries the authoritative total)
      run.usage = { input: (run.usage?.input || 0) + (d.usage?.input || 0), output: (run.usage?.output || 0) + (d.usage?.output || 0) };
      break;
    case 'approval.requested':
      run.approvals.push({ ...d, nodeId: ev.nodeId, nodeName: ev.nodeName });
      ns().status = 'waiting';
      setOpenSpan(run, ev.nodeId, 'waiting');
      break;
    case 'approval.resolved':
      run.approvals = run.approvals.filter((a) => a.approvalId !== d.approvalId);
      if (ns().status === 'waiting') { ns().status = 'running'; setOpenSpan(run, ev.nodeId, 'running'); }
      break;
    case 'memory.write':
      run.memory[d.key] = { value: d.value, writtenBy: ev.nodeName, version: d.version, at: ev.ts };
      break;
    case 'run.end':
      Object.assign(run, {
        status: d.status, durationMs: d.durationMs, usage: d.usage, error: d.error, finalOutput: d.finalOutput, outputs: d.outputs || [],
        warnings: d.warnings || [],
      });
      {
        const cut = d.status === 'interrupted' ? 'interrupted' : 'cancelled';
        for (const s of Object.values(run.nodeStates)) if (s.status === 'running' || s.status === 'waiting') s.status = cut;
        for (const sp of run.spans) if (sp.status === 'running' || sp.status === 'waiting') sp.status = cut;
      }
      run.approvals = [];
      break;
    default: break;
  }
}

export async function startRun(input) {
  if (state.run?.live) return toast('A run is already in progress', 'error');
  await api.saveWorkflow(state.wf).catch(() => {});
  let runId;
  try { ({ runId } = await api.startRun(state.wf, input)); }
  catch (e) { return toast(e.message, 'error'); }
  const run = newRunState(runId, state.wf, input);
  state.run = run;
  emit('run:reset');
  connect(run);
}

function connect(run) {
  const es = new EventSource(`/api/runs/${run.id}/events`);
  const seen = new Set();
  es.onmessage = (m) => {
    const ev = JSON.parse(m.data);
    if (seen.has(ev.seq)) return;
    seen.add(ev.seq);
    reduce(run, ev);
    if (state.run === run) emit('run:event', ev);
  };
  es.addEventListener('end', () => {
    es.close();
    run.live = false;
    if (state.run === run) emit('run:end');
    emit('runs:changed');
  });
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED && run.live) { run.live = false; if (state.run === run) emit('run:end'); }
  };
}

export async function cancel() {
  if (!state.run?.live) return;
  try { await api.cancelRun(state.run.id); } catch (e) { toast(e.message, 'error'); }
}

export async function decide(approvalId, approve) {
  if (!state.run) return;
  try { await api.decide(state.run.id, approvalId, approve); } catch (e) { toast(e.message, 'error'); }
}

/** Load a finished run from history into the UI (read-only replay). */
export async function openRun(id) {
  const rec = await api.getRun(id);
  const run = newRunState(rec.id, { id: rec.workflowId }, rec.input);
  run.live = false;
  for (const ev of rec.events) reduce(run, ev);
  // A run that is still going on the server keeps streaming.
  state.run = run;
  emit('run:reset');
  if (rec.status === 'running' || rec.status === 'pending') { Object.assign(run, { live: true, events: [], nodeStates: {}, memory: {}, spans: [], loops: {} }); connect(run); }
}
