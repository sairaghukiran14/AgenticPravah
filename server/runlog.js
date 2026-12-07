// Write-ahead run log. While a run is in flight, every trace event is appended to
// data/runs/<id>.events.ndjson as it happens. When the run ends, the full record is written
// to data/runs/<id>.json and the log is deleted. If the server stops first (crash, restart,
// Ctrl-C), the log survives and recoverInterruptedRuns() turns it into a run record with
// status "interrupted" on the next start, so the partial trace is never lost.
//
// Line 1 is a header ({kind:"header", run metadata + workflow}); every other line is one event.
// Durability: lines are written with appendFile (one write per event, in order) — they survive a
// process crash; they are not fsynced, so a power loss can drop the last few events.
import fs from 'node:fs/promises';
import path from 'node:path';

const LOG_SUFFIX = '.events.ndjson';

export class RunLog {
  constructor(dir, runId) {
    this.file = path.join(dir, `${runId}${LOG_SUFFIX}`);
    this.chain = Promise.resolve();
    this.closed = false;
    this.failed = null;
  }

  /** Queue a line; writes happen strictly in order, never concurrently. */
  write(obj) {
    if (this.closed) return this.chain;
    const line = JSON.stringify(obj) + '\n';
    this.chain = this.chain.then(() => fs.appendFile(this.file, line)).catch((e) => {
      if (!this.failed) { this.failed = e; console.error(`run log ${this.file}: ${e.message}`); }
    });
    return this.chain;
  }

  /** Start logging a run: header first, then every event (including ones already emitted). */
  static attach(dir, run) {
    const log = new RunLog(dir, run.id);
    log.write({
      kind: 'header', id: run.id, userId: run.userId || null, workflowId: run.workflow.id, workflowName: run.workflow.name,
      input: run.input, startedAt: new Date().toISOString(), workflow: run.workflow,
    });
    for (const ev of run.events) log.write(ev);
    log.unsubscribe = run.subscribe((ev) => log.write(ev));
    return log;
  }

  /** Stop logging and delete the log (call after the final record has been written). */
  async discard() {
    this.unsubscribe?.();
    this.closed = true;
    await this.chain;
    await fs.unlink(this.file).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  }
}

/** Parse an NDJSON log, ignoring a torn last line. */
export function parseLog(text) {
  const lines = text.split('\n').filter(Boolean);
  const out = [];
  for (const l of lines) {
    try { out.push(JSON.parse(l)); } catch { /* torn write (crash mid-line): skip it */ }
  }
  const header = out[0]?.kind === 'header' ? out.shift() : null;
  return { header, events: out };
}

/** Rebuild a run record from a log whose run never finished. */
export function recordFromLog({ header, events }, { reason = 'The server stopped while this run was in progress.' } = {}) {
  const start = events.find((e) => e.type === 'run.start');
  const last = events.at(-1);
  const t = last?.t ?? 0;
  const nodeStates = {};
  const memory = {};
  const usage = { input: 0, output: 0 };
  const outputs = [];
  for (const ev of events) {
    const d = ev.data || {};
    const st = ev.nodeId ? (nodeStates[ev.nodeId] ||= { status: 'pending' }) : null;
    switch (ev.type) {
      case 'memory.init': for (const [k, e] of Object.entries(d.entries || {})) memory[k] = e; break;
      case 'node.start': Object.assign(st, { status: 'running', iterations: d.iteration || 1 }); break;
      case 'node.end':
        Object.assign(st, { status: 'done', output: d.output, durationMs: d.durationMs, usage: d.usage, branch: d.branch });
        if (ev.nodeType === 'output') outputs.push({ nodeId: ev.nodeId, name: ev.nodeName, text: d.output });
        break;
      case 'node.skip': st.status = 'skipped'; break;
      case 'node.error': Object.assign(st, { status: 'error', error: d.error }); break;
      case 'llm.response': usage.input += d.usage?.input || 0; usage.output += d.usage?.output || 0; break;
      case 'memory.write': memory[d.key] = { value: d.value, version: d.version, writtenBy: ev.nodeName, at: ev.ts }; break;
      default: break;
    }
  }
  const finished = events.find((e) => e.type === 'run.end');
  if (finished) {
    // The run did finish, but its final record was never written (e.g. disk error): keep its real outcome.
    const d = finished.data || {};
    return {
      id: header?.id, workflowId: header?.workflowId ?? start?.data?.workflowId, workflowName: header?.workflowName ?? start?.data?.name,
      status: d.status, error: d.error ?? null, input: header?.input ?? start?.data?.input ?? '',
      startedAt: header?.startedAt ?? start?.ts ?? null, durationMs: d.durationMs ?? t, usage: d.usage || usage,
      finalOutput: d.finalOutput ?? '', outputs: d.outputs || outputs, memory, nodeStates,
      workflow: header?.workflow ?? null, events, recovered: true,
    };
  }
  for (const s of Object.values(nodeStates)) if (s.status === 'running') s.status = 'interrupted';
  const finalOutput = outputs.map((o) => o.text).join('\n\n---\n\n');
  const end = {
    seq: events.length ? events.at(-1).seq + 1 : 0, type: 'run.end', t, ts: new Date().toISOString(),
    data: { status: 'interrupted', error: reason, durationMs: t, usage, outputs, finalOutput, recovered: true },
  };
  return {
    id: header?.id, workflowId: header?.workflowId ?? start?.data?.workflowId, workflowName: header?.workflowName ?? start?.data?.name,
    status: 'interrupted', error: reason, input: header?.input ?? start?.data?.input ?? '',
    startedAt: header?.startedAt ?? start?.ts ?? null, durationMs: t, usage, finalOutput, outputs, memory, nodeStates,
    workflow: header?.workflow ?? null, events: [...events, end], recovered: true,
  };
}

/** On startup: convert every leftover log into an "interrupted" run record. Returns the ids. */
export async function recoverInterruptedRuns(store) {
  const dir = store.paths.runs;
  const names = (await fs.readdir(dir)).filter((n) => n.endsWith(LOG_SUFFIX));
  const recovered = [];
  for (const n of names) {
    const id = n.slice(0, -LOG_SUFFIX.length);
    const file = path.join(dir, n);
    try {
      const parsed = parseLog(await fs.readFile(file, 'utf8'));
      // Multi-tenant store: the run goes back to the account that started it (from the log header).
      const scope = store.forUser ? (parsed.header?.userId ? store.forUser(parsed.header.userId) : null) : store;
      // If the final record exists the run did finish; the log is just a leftover from a crash during cleanup.
      if (scope && !(await scope.read('runs', id))) {
        const rec = recordFromLog(parsed);
        rec.id = id;
        await scope.write('runs', id, rec);
        recovered.push(id);
      }
      await fs.unlink(file);
    } catch (e) {
      console.error(`could not recover run ${id}: ${e.message}`);
    }
  }
  return recovered;
}
