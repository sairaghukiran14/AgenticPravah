// Bottom panel (Trace · Memory · Output · Runs) and the human-approval overlay.
import { h, icon, clip, fmtMs, fmtTok, pretty, toast, fill } from './util.js';
import * as S from './store.js';
import * as api from './api.js';
import * as R from './run.js';

const { state } = S;

// ------------------------------------------------------------ trace helpers
const CATEGORY = {
  'run.start': 'flow', 'run.end': 'flow', 'node.start': 'flow', 'node.end': 'flow', 'node.skip': 'flow', 'condition.eval': 'flow', 'loop.iteration': 'flow', 'loop.exhausted': 'issue', 'llm.truncated': 'issue', 'tool.unavailable': 'issue', 'budget.exceeded': 'issue', 'credits.exhausted': 'issue',
  'llm.request': 'llm', 'llm.response': 'llm',
  'tool.call': 'tool', 'tool.result': 'tool', 'rag.retrieve': 'tool',
  'memory.read': 'memory', 'memory.write': 'memory', 'memory.init': 'memory',
  'permission.denied': 'issue', 'node.error': 'issue', 'approval.requested': 'issue', 'approval.resolved': 'issue',
};
const FILTERS = [['all', 'All'], ['flow', 'Flow'], ['llm', 'Model'], ['tool', 'Tools'], ['memory', 'Memory'], ['issue', 'Issues']];

function summarize(ev) {
  const d = ev.data || {};
  switch (ev.type) {
    case 'run.start': return `Run started — input: ${clip(d.input, 70)}`;
    case 'run.end': return `Run ${d.status}${d.error ? `: ${clip(d.error, 80)}` : ''} · ${fmtMs(d.durationMs)} · ${fmtTok(d.usage)}${d.creditsMc != null ? ` · ${(d.creditsMc / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} credits` : ''}${d.warnings?.length ? ` · ⚠ ${d.warnings.length} warning${d.warnings.length > 1 ? 's' : ''}` : ''}`;
    case 'llm.truncated': return `⚠ cut off at the ${d.maxTokens}-token limit${d.droppedToolCalls?.length ? ` — tool call ${d.droppedToolCalls.join(', ')} not executed` : ''}${d.policy === 'fail' ? ' → node fails' : ' → partial answer kept'}`;
    case 'credits.exhausted': return `⛔ out of credits after using ${(d.creditsMc / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 })} — stopping the run. Buy credits on the Account page.`;
    case 'rag.retrieve': return `📚 ${d.via === 'auto' ? 'retrieved' : 'searched'} “${clip(d.query, 50)}” → ${d.sources?.length || 0} passage${d.sources?.length === 1 ? '' : 's'}${d.sources?.length ? `: ${d.sources.slice(0, 3).map((x) => `${x.ref} ${clip(x.title, 24)}`).join(', ')}` : ''} · ${fmtMs(d.ms)}`;
    case 'tool.unavailable': return `⚠ granted tool ${d.tool} is unavailable — ${d.reason}`;
    case 'budget.exceeded': return `⛔ token budget exceeded: ${d.used.toLocaleString()} / ${d.budget.toLocaleString()} — stopping the run`;
    case 'node.start': return d.iteration > 1 ? `started (pass ${d.iteration})` : 'started';
    case 'node.end': return `finished · ${fmtMs(d.durationMs)}${d.usage?.output ? ` · ${fmtTok(d.usage)}` : ''}${d.branch ? ` · took ${d.branch} branch` : ''}`;
    case 'node.skip': return `skipped (${d.reason})`;
    case 'node.error': return `error: ${clip(d.error, 100)}`;
    case 'loop.iteration': return `↻ loop ${d.iteration}/${d.max} — back to “${d.target}”`;
    case 'loop.exhausted': return `⚠ loop limit (${d.max}) reached — exiting via the ${d.forced} port`;
    case 'condition.eval': return d.mode === 'llm' ? `asked model → ${d.answer} → ${d.result}` : `${clip(d.expression, 60)} → ${d.result}`;
    case 'llm.request': return `→ ${d.model} · ${d.messageCount} msg · ${d.tools.length} tools`;
    case 'llm.response': return `← ${fmtMs(d.ms)} · ${fmtTok(d.usage)}${d.toolCalls?.length ? ` · wants ${d.toolCalls.map((t) => t.name).join(', ')}` : ''} · ${clip(d.text, 60)}`;
    case 'tool.call': return `${d.tool}(${clip(JSON.stringify(d.input), 70)})`;
    case 'tool.result': return d.ok ? `${d.tool} ✓ ${fmtMs(d.ms)}${d.clippedForModel ? ` · model saw ${(d.chars - d.clippedForModel).toLocaleString()} of ${d.chars.toLocaleString()} chars` : ''} · ${clip(d.output, 70)}` : `${d.tool} ✗ ${clip(d.error, 80)}`;
    case 'memory.read': return `read ${d.keys.join(', ')} (${d.via})`;
    case 'memory.write': return `wrote “${d.key}” v${d.version} (${d.via}) · ${clip(d.value, 60)}`;
    case 'memory.init': return `loaded ${Object.keys(d.entries).length} key(s): ${Object.keys(d.entries).join(', ')}`;
    case 'permission.denied': return `🚫 ${d.tool}: ${d.reason}`;
    case 'approval.requested': return `🔒 awaiting approval for ${d.tool}`;
    case 'approval.resolved': return `${d.approved ? '✅ approved' : '⛔ denied'} ${d.tool} — ${d.reason}`;
    default: return ev.type;
  }
}

function detail(ev) {
  const d = ev.data || {};
  if (ev.type === 'llm.request') {
    return [kv('model', d.model), kv('tools', d.tools.join(', ') || '—'), block('system prompt', d.system), block('last message', unwrapBlocks(d.lastMessage))];
  }
  if (ev.type === 'llm.response') {
    return [kv('stop reason', d.stopReason), kv('latency', fmtMs(d.ms)), kv('tokens', `${d.usage?.input} in / ${d.usage?.output} out`), block('text', d.text), d.toolCalls?.length ? block('tool calls', pretty(d.toolCalls)) : null];
  }
  return [h('pre', { class: 'out' }, pretty(d))];
}
const kv = (k, v) => h('div', { class: 'kv' }, h('span', null, k), h('b', null, String(v)));
const block = (label, text) => h('div', { class: 'blk' }, h('div', { class: 'blk-label' }, label), h('pre', { class: 'out' }, text || '(empty)'));
function unwrapBlocks(s) {
  try {
    const blocks = JSON.parse(s);
    return blocks.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? `[tool result${b.is_error ? ' (error)' : ''}]\n${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}` : JSON.stringify(b))).join('\n\n');
  } catch { return s; }
}

const STATUS_LABEL = { running: 'Running', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', pending: 'Pending', interrupted: 'Interrupted' };

// ------------------------------------------------------------ the panel
export function mountPanels(root, { onToggle }) {
  let active = localStorage.getItem('pravah.tab') || 'trace';
  let filter = 'all';
  let nodeFilter = null;
  let collapsed = false;

  const tabs = [['trace', 'Trace', 'trace'], ['memory', 'Memory', 'memory'], ['output', 'Output', 'output'], ['runs', 'Runs', 'runs']];
  let badgeEl = null;
  const tabBar = h('div', { class: 'tabs' });
  const status = h('div', { class: 'run-status' });
  const body = h('div', { class: 'panel-body' });
  const collapseBtn = h('button', { class: 'icon-btn', title: 'Collapse / expand', onClick: () => { collapsed = !collapsed; root.classList.toggle('collapsed', collapsed); onToggle?.(collapsed); } }, icon('chevron', 16));
  root.replaceChildren(h('div', { class: 'panel-head' }, tabBar, status, collapseBtn), body);

  const renderTabs = () => tabBar.replaceChildren(...tabs.map(([id, label, ic]) =>
    h('button', { class: `tab ${active === id ? 'active' : ''}`, onClick: () => { active = id; try { localStorage.setItem('pravah.tab', id); } catch {} if (collapsed) { collapsed = false; root.classList.remove('collapsed'); onToggle?.(false); } renderTabs(); renderBody(); } },
      icon(ic, 14), label, id === 'trace' && state.run ? (badgeEl = h('span', { class: 'badge' }, state.run.events.length)) : null)));

  const renderStatus = () => {
    const r = state.run;
    if (!r) return fill(status, h('span', { class: 'hint' }, 'No run yet'));
    fill(status,
      h('span', { class: `chip-status s-${r.status}` }, r.status === 'running' ? h('span', { class: 'spinner' }) : null, STATUS_LABEL[r.status] || r.status),
      r.durationMs != null ? h('span', null, fmtMs(r.durationMs)) : null,
      r.usage.input + r.usage.output ? h('span', null, fmtTok(r.usage)) : null);
  };

  // ---------------- trace
  let traceEl = null, rendered = 0, listEl = null, timelineEl = null, runId = null;
  const buildTrace = () => {
    rendered = 0; runId = state.run?.id;
    if (!state.run) return h('div', { class: 'empty' }, icon('trace', 28), h('div', null, 'Run the workflow to see a live execution trace.'), h('div', { class: 'hint' }, 'Every model call, tool call, memory access, permission check and routing decision shows up here.'));
    timelineEl = h('div', { class: 'timeline' });
    listEl = h('div', { class: 'events' });
    const filters = h('div', { class: 'filters' }, FILTERS.map(([id, label]) => h('button', { class: `filter ${filter === id ? 'on' : ''}`, onClick: (e) => { filter = id; [...e.currentTarget.parentNode.children].forEach((c) => c.classList.remove('on')); e.currentTarget.classList.add('on'); applyFilter(); } }, label)),
      nodeFilter ? h('button', { class: 'filter on', onClick: () => { nodeFilter = null; renderBody(); } }, `node: ${S.findNode(nodeFilter)?.name || nodeFilter} ✕`) : null);
    traceEl = h('div', { class: 'trace' }, h('div', { class: 'trace-left' }, h('div', { class: 'col-title' }, 'Timeline'), timelineEl), h('div', { class: 'trace-right' }, filters, listEl));
    renderTimeline(); appendEvents();
    return traceEl;
  };

  const eventRow = (ev) => {
    const cat = CATEGORY[ev.type] || 'flow';
    const row = h('div', { class: `ev c-${cat} t-${ev.type.replace('.', '-')}`, dataset: { cat, node: ev.nodeId || '' } },
      h('div', { class: 'ev-line' },
        h('span', { class: 'ev-t mono' }, `+${fmtMs(ev.t)}`),
        h('span', { class: 'ev-type' }, ev.type),
        ev.nodeName ? h('span', { class: 'ev-node' }, ev.nodeName) : null,
        h('span', { class: 'ev-sum' }, summarize(ev))),
    );
    const det = h('div', { class: 'ev-detail' });
    row.firstChild.addEventListener('click', () => {
      row.classList.toggle('open');
      if (row.classList.contains('open') && !det.firstChild) det.append(...detail(ev).filter(Boolean));
    });
    row.append(det);
    return row;
  };

  const rowVisible = (row) => (filter === 'all' || row.dataset.cat === filter) && (!nodeFilter || row.dataset.node === nodeFilter);
  const applyFilter = () => listEl && [...listEl.children].forEach((r) => { r.style.display = rowVisible(r) ? '' : 'none'; });

  const appendEvents = () => {
    const events = state.run?.events || [];
    const stick = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 40;
    for (; rendered < events.length; rendered++) {
      const ev = events[rendered];
      const row = eventRow(ev);
      row.style.display = rowVisible(row) ? '' : 'none';
      listEl.append(row);
    }
    if (stick) listEl.scrollTop = listEl.scrollHeight;
  };

  const renderTimeline = () => {
    const r = state.run;
    if (!timelineEl || !r) return;
    const spans = r.spans;
    const last = r.events[r.events.length - 1];
    const total = Math.max(r.durationMs || 0, last?.t || 0, ...spans.map((s) => s.startedAt + (s.durationMs || 0)), 1);
    timelineEl.replaceChildren(...spans.map((s) => {
      const left = (s.startedAt / total) * 100;
      const width = Math.max(((s.durationMs ?? (last.t - s.startedAt)) / total) * 100, 0.8);
      const label = `${s.name}${s.iteration > 1 ? ` ↻${s.iteration}` : ''}`;
      return h('div', { class: `tl-row ${nodeFilter === s.id ? 'sel' : ''}`, onClick: () => { nodeFilter = nodeFilter === s.id ? null : s.id; renderBody(); } },
        h('div', { class: 'tl-name', title: label }, h('span', { class: `dot st-${s.status}` }), label),
        h('div', { class: 'tl-track' }, h('div', { class: `tl-bar st-${s.status}`, style: { left: `${left}%`, width: `${Math.min(width, 100 - left)}%` } })),
        h('div', { class: 'tl-dur mono' }, s.durationMs != null ? fmtMs(s.durationMs) : '…'));
    }), spans.length ? h('div', { class: 'tl-axis mono' }, h('span', null, '0'), h('span', null, fmtMs(total))) : h('div', { class: 'hint' }, 'Waiting for the first node…'));
  };

  // ---------------- memory
  const buildMemory = () => {
    const wf = state.wf;
    const run = state.run;
    const persistent = wf.settings?.memoryScope === 'persistent';
    const live = h('div', { class: 'mem-live' });
    const fillLive = (entries, label) => {
      const keys = Object.keys(entries);
      live.replaceChildren(
        h('div', { class: 'col-title' }, label, h('span', { class: 'count' }, keys.length)),
        keys.length ? h('table', { class: 'mem-table' },
          h('thead', null, h('tr', null, ['Key', 'Value', 'Written by', 'Ver'].map((t) => h('th', null, t)))),
          h('tbody', null, keys.map((k) => {
            const e = entries[k];
            const tr = h('tr', { class: 'mem-row' },
              h('td', { class: 'mono key' }, k), h('td', { class: 'val' }, clip(e.value, 110)), h('td', null, e.writtenBy), h('td', { class: 'mono' }, `v${e.version}`));
            const det = h('tr', { class: 'mem-detail' }, h('td', { colspan: 4 }, h('pre', { class: 'out' }, e.value)));
            det.style.display = 'none';
            tr.addEventListener('click', () => { det.style.display = det.style.display === 'none' ? '' : 'none'; });
            return [tr, det];
          }))) : h('div', { class: 'hint pad' }, 'Nothing in shared memory yet. Agents write here via “Save output to key” or the memory_set tool.'));
    };
    if (run) fillLive(run.memory, run.live ? 'Live shared memory' : 'Memory at end of run');
    else if (persistent) { fillLive({}, 'Persisted memory'); api.getPersistedMemory(wf.id).then((m) => fillLive(m, 'Persisted memory (from earlier runs)')).catch(() => {}); }
    else fillLive({}, 'Shared memory');

    // seed editor
    const seedList = h('div', { class: 'seed-list' });
    const renderSeeds = () => {
      const entries = Object.entries(wf.seedMemory || {});
      seedList.replaceChildren(...entries.map(([k, v]) => {
        let key = k;
        return h('div', { class: 'seed-row' },
          h('input', { class: 'mono', value: k, 'aria-label': 'key', onChange: (e) => { const nk = e.target.value.trim(); if (!nk || nk === key) return; S.updateWorkflow((w) => { const val = w.seedMemory[key]; delete w.seedMemory[key]; w.seedMemory[nk] = val; }, 'seed'); key = nk; renderSeeds(); } }),
          h('textarea', { rows: 1, 'aria-label': 'value', value: v, onInput: (e) => S.updateWorkflow((w) => { w.seedMemory[key] = e.target.value; }, `seed:${k}`) }),
          h('button', { class: 'icon-btn', title: 'Remove', onClick: () => { S.updateWorkflow((w) => { delete w.seedMemory[key]; }, 'seed'); renderSeeds(); } }, icon('x', 14)));
      }), h('button', { class: 'btn small', onClick: () => { S.updateWorkflow((w) => { w.seedMemory ||= {}; let k = 'key', i = 1; while (k in w.seedMemory) k = `key${++i}`; w.seedMemory[k] = ''; }, 'seed'); renderSeeds(); } }, icon('plus', 13), 'Add key'));
    };
    renderSeeds();
    return h('div', { class: 'memory' },
      h('div', { class: 'mem-left' },
        h('div', { class: 'col-title' }, 'Scope'),
        h('div', { class: 'seg' }, [['run', 'This run only'], ['persistent', 'Persist across runs']].map(([v, label]) =>
          h('button', { class: `seg-btn ${(wf.settings?.memoryScope || 'run') === v ? 'on' : ''}`, onClick: () => { S.updateWorkflow((w) => { w.settings.memoryScope = v; }, 'memscope'); renderBody(); } }, label))),
        h('div', { class: 'hint' }, persistent ? 'Values written by agents are saved and available to the next run.' : 'Memory starts from the initial values below and is discarded after the run.'),
        persistent ? h('button', { class: 'btn small danger', onClick: async () => { await api.clearPersistedMemory(wf.id); toast('Persisted memory cleared'); renderBody(); } }, icon('trash', 13), 'Clear persisted') : null,
        h('div', { class: 'col-title', style: { marginTop: '14px' } }, 'Initial values'), seedList),
      h('div', { class: 'mem-right' }, live));
  };

  // ---------------- output
  const buildOutput = () => {
    const r = state.run;
    if (!r) return h('div', { class: 'empty' }, icon('output', 28), h('div', null, 'The final result appears here after a run.'));
    const parts = [];
    if (r.error && r.status !== 'interrupted') parts.push(h('div', { class: 'banner bad' }, icon('alert', 15), r.error));
    for (const [id, s] of Object.entries(r.nodeStates)) {
      if (s.status === 'error' && !(r.error || '').startsWith(`${s.name}:`)) parts.push(h('div', { class: 'banner bad' }, icon('alert', 15), `${s.name || id} failed: ${s.error}`));
    }
    if (r.status === 'running') parts.push(h('div', { class: 'banner info' }, h('span', { class: 'spinner' }), 'Running…'));
    if (r.status === 'cancelled') parts.push(h('div', { class: 'banner warn' }, 'Run cancelled.'));
    if (r.status === 'interrupted') parts.push(h('div', { class: 'banner warn' }, icon('alert', 15), 'The server stopped while this run was in progress. Everything it did up to that point is in the Trace tab; re-run it to finish.'));
    for (const w of r.warnings || []) parts.push(h('div', { class: 'banner warn' }, icon('alert', 15), `${w.nodeName}: ${w.message}`));
    if (r.outputs.length > 1) parts.push(h('div', { class: 'hint' }, `${r.outputs.length} output nodes produced results (shown in order, separated by a rule).`));
    const text = r.finalOutput;
    if (text) {
      parts.push(h('div', { class: 'out-actions' }, h('button', { class: 'btn small', onClick: () => navigator.clipboard?.writeText(text).then(() => toast('Copied')) }, icon('copy', 13), 'Copy')));
      for (const o of r.outputs.length ? r.outputs : [{ name: 'Result', text }]) parts.push(h('div', { class: 'result' }, h('div', { class: 'blk-label' }, o.name), h('pre', { class: 'out big' }, o.text)));
    } else if (r.status !== 'running') parts.push(h('div', { class: 'hint pad' }, 'No output was produced.'));
    return h('div', { class: 'output' }, parts);
  };

  // ---------------- runs
  const buildRuns = () => {
    const box = h('div', { class: 'runs' }, h('div', { class: 'hint pad' }, 'Loading…'));
    api.listRuns().then((all) => {
      const mine = all.filter((r) => r.workflowId === state.wf.id);
      box.replaceChildren(...(mine.length ? mine.map((r) => h('button', { class: `run-row ${state.run?.id === r.id ? 'on' : ''}`, onClick: () => R.openRun(r.id) },
        h('span', { class: `chip-status s-${r.status}` }, STATUS_LABEL[r.status] || r.status),
        h('span', { class: 'rr-time' }, r.startedAt ? new Date(r.startedAt).toLocaleString() : ''),
        h('span', { class: 'rr-in' }, clip(r.input, 70)),
        h('span', { class: 'rr-meta mono' }, r.durationMs != null ? fmtMs(r.durationMs) : '', r.usage ? ` · ${fmtTok(r.usage)}` : '')))
        : [h('div', { class: 'hint pad' }, 'No runs for this workflow yet.')]));
    }).catch((e) => box.replaceChildren(h('div', { class: 'hint pad' }, e.message)));
    return box;
  };

  function renderBody() {
    renderTabs();
    if (!state.wf) return body.replaceChildren(h('div', { class: 'empty' }, h('span', { class: 'spinner' })));
    const el = active === 'trace' ? buildTrace() : active === 'memory' ? buildMemory() : active === 'output' ? buildOutput() : buildRuns();
    body.replaceChildren(el);
  }

  // ---------------- wiring
  S.on('run:reset', () => { nodeFilter = null; renderStatus(); renderBody(); });
  S.on('run:event', (ev) => {
    renderStatus();
    if (active === 'trace' && traceEl && runId === state.run.id) {
      appendEvents();
      if (ev.type.startsWith('node.') || ev.type === 'run.end' || ev.type === 'approval.requested' || ev.type === 'approval.resolved') renderTimeline();
    } else if (active === 'memory' && (ev.type === 'memory.write' || ev.type === 'run.end')) renderBody();
    else if (active === 'output' && (ev.type === 'run.end' || ev.type === 'node.end')) renderBody();
    renderTabs();
  });
  S.on('run:end', () => { renderStatus(); if (active !== 'trace') renderBody(); });
  S.on('runs:changed', () => { if (active === 'runs') renderBody(); });
  S.on('wf:loaded', () => { renderStatus(); renderBody(); });
  S.on('open-tab', (id) => { active = id; renderBody(); });
  renderStatus();
  renderBody();
}

// ------------------------------------------------------------ approvals overlay
export function mountApprovals(root) {
  const render = () => {
    const list = state.run?.live ? state.run.approvals : [];
    root.replaceChildren(...list.map((a) => h('div', { class: 'approval' },
      h('div', { class: 'ap-title' }, icon('lock', 15), h('b', null, a.nodeName), ' wants to call ', h('code', null, a.tool)),
      h('pre', { class: 'out' }, pretty(a.input)),
      h('div', { class: 'ap-actions' },
        h('button', { class: 'btn small', onClick: () => R.decide(a.approvalId, false) }, 'Deny'),
        h('button', { class: 'btn small primary', onClick: () => R.decide(a.approvalId, true) }, icon('check', 13), 'Approve')))));
  };
  S.on('run:event', (ev) => { if (ev.type.startsWith('approval.') || ev.type === 'run.end') render(); });
  S.on('run:reset', render);
  S.on('run:end', render);
}
