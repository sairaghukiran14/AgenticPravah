// Right-hand inspector: configure the selected node / edge, or the workflow itself.
import { h, icon, clip, fmtMs, fmtTok, toast, fill } from './util.js';
import * as S from './store.js';
import * as api from './api.js';
import { parse, evaluate, CONDITION_FUNCTIONS } from '/shared/expr.js';
import { buildScope, nodeSlugs } from '/shared/scope.js';

// Number inputs report text while typing; keep the stored value a whole number in the range the
// server's shape check (shared/schema.js) accepts, so autosave never stores an invalid workflow.
const clampInt = (v, lo, hi, fallback) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback; };

const { state } = S;

// ------------------------------------------------------------ form primitives
const field = (label, control, hint) =>
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'hint' }, hint) : null);

const input = (value, onInput, attrs = {}) => h('input', { type: 'text', value: value ?? '', onInput: (e) => onInput(e.target.value), spellcheck: 'false', ...attrs });

const textarea = (value, onInput, rows = 4, attrs = {}) =>
  h('textarea', { rows, value: value ?? '', onInput: (e) => onInput(e.target.value), spellcheck: 'false', ...attrs });

const select = (value, options, onChange) =>
  h('select', { onChange: (e) => onChange(e.target.value) },
    options.map(([v, label]) => h('option', { value: v, selected: v === value }, label)));

const check = (label, checked, onChange, title) =>
  h('label', { class: 'check', title }, h('input', { type: 'checkbox', checked: !!checked, onChange: (e) => onChange(e.target.checked) }), h('span', null, label));

function section(title, ic, children, { open = true, count } = {}) {
  const d = h('details', { class: 'section', open }, h('summary', null, icon(ic, 14), h('span', null, title), count != null ? h('span', { class: 'count' }, count) : null), h('div', { class: 'section-body' }, children));
  return d;
}

// ------------------------------------------------------------ variable chips
let lastTextarea = null;
function insertAtCaret(text) {
  const ta = lastTextarea;
  if (!ta || !ta.isConnected) return toast('Click into a prompt box first, then click a variable.');
  const s = ta.selectionStart ?? ta.value.length;
  ta.setRangeText(text, s, ta.selectionEnd ?? s, 'end');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
}

function variableChips(nodeId, { includeInputs = true } = {}) {
  const wf = state.wf;
  const slugs = nodeSlugs(wf);
  const memKeys = new Set(Object.keys(wf.seedMemory || {}));
  for (const n of wf.nodes) if (n.config?.memory?.writeKey) memKeys.add(n.config.memory.writeKey);
  const vars = [
    ['{{input}}', 'The original run input'],
    ...(includeInputs ? [['{{inputs}}', 'Outputs of all connected upstream nodes'], ['{{prev}}', 'Output of the first upstream node']] : []),
    ...[...memKeys].map((k) => [`{{memory.${k}}}`, `Shared memory: ${k}`]),
    ...wf.nodes.filter((n) => n.id !== nodeId && n.type !== 'input').map((n) => [`{{nodes.${slugs[n.id]}.output}}`, `Output of ${n.name}`]),
  ];
  return h('div', { class: 'var-chips' },
    h('div', { class: 'hint' }, 'Click a variable to insert it into the focused prompt box'),
    h('div', { class: 'chip-row' }, vars.map(([v, t]) => h('button', { class: 'var-chip mono', title: t, onMousedown: (e) => e.preventDefault(), onClick: () => insertAtCaret(v) }, v))));
}

// ------------------------------------------------------------ pieces
function nameField(node) {
  return h('div', { class: 'insp-head' },
    h('span', { class: `type-badge t-${node.type}` }, icon(node.type, 15)),
    h('input', { class: 'name-input', type: 'text', value: node.name, 'aria-label': 'Node name', onInput: (e) => S.updateNode(node.id, (n) => { n.name = e.target.value || 'Untitled'; }, `name:${node.id}`) }),
    h('button', { class: 'icon-btn', title: 'Duplicate (⌘D)', onClick: () => S.duplicateNode(node.id) }, icon('dup', 15)),
    h('button', { class: 'icon-btn danger', title: 'Delete (⌫)', onClick: () => S.removeNode(node.id) }, icon('trash', 15)),
  );
}

function modelField(node) {
  const cfg = node.config;
  const models = state.meta.models;
  const listId = `models-${node.id}`;
  const cur = models.find((m) => m.id === cfg.model);
  const status = h('div', { class: 'provider-status' });
  const upd = () => {
    const m = models.find((x) => x.id === cfg.model);
    const p = state.meta.providers.find((x) => x.id === (m?.provider || (String(cfg.model).startsWith('claude') ? 'anthropic' : String(cfg.model).startsWith('mock') ? 'mock' : '')));
    status.replaceChildren(
      h('span', { class: `dot ${p?.available ? 'ok' : 'bad'}` }),
      p ? (p.available ? `${p.label} ready` : `${p.label}: set ANTHROPIC_API_KEY on the server`) : 'Unknown provider — use a claude-* or mock/* id');
  };
  upd();
  return [
    field('Model',
      h('div', { class: 'model-pick' },
        input(cfg.model, (v) => { S.updateNode(node.id, (n) => { n.config.model = v.trim(); }, `model:${node.id}`); upd(); }, { list: listId, placeholder: 'claude-sonnet-5-5' }),
        h('datalist', { id: listId }, models.map((m) => h('option', { value: m.id }, m.label))),
      ), cur?.label),
    status,
  ];
}

function toolsSection(node) {
  const cfg = node.config;
  cfg.tools ||= [];
  cfg.permissions ||= {};
  const tools = state.meta.tools;
  const host = h('div');
  const render = () => {
    const granted = (n) => cfg.tools.find((t) => t.name === n);
    const hasHttp = !!granted('http_fetch');
    const hasMemRead = !!granted('memory_get') || !!granted('memory_list');
    const hasMemWrite = !!granted('memory_set');
    const builtins = tools.filter((t) => !t.source);
    const byServer = new Map();
    for (const t of tools) if (t.source?.type === 'mcp') (byServer.get(t.source.server) || byServer.set(t.source.server, []).get(t.source.server)).push(t);
    const servers = new Map((state.meta.mcp?.servers || []).map((s) => [s.name, s]));
    // granted MCP tools that the server no longer offers (server down / tool removed)
    const missing = cfg.tools.filter((g) => !tools.some((t) => t.name === g.name));
    const row = (t) => {
        const g = granted(t.name);
        return h('div', { class: `tool-row ${g ? 'on' : ''}` },
          h('label', { class: 'tool-main', title: `${t.name}\n\n${t.description}` },
            h('input', { type: 'checkbox', checked: !!g, onChange: (e) => {
              S.updateNode(node.id, (n) => {
                if (e.target.checked) {
                  const defaults = { memory_get: ['memoryRead'], memory_list: ['memoryRead'], memory_set: ['memoryWrite'], knowledge_search: ['knowledge'], knowledge_collections: ['knowledge'] };
                  n.config.tools.push({ name: t.name, approval: t.risk === 'write' });
                  for (const key of defaults[t.name] || []) if (!n.config.permissions[key]) n.config.permissions[key] = '*';
                } else n.config.tools = n.config.tools.filter((x) => x.name !== t.name);
              }, `tools:${node.id}`);
              render();
            } }),
            h('span', { class: 'tool-name mono' }, t.source ? t.source.tool : t.name),
            h('span', { class: `risk r-${t.risk}` }, t.risk)),
          g && t.requireApproval ? h('label', { class: 'approve', title: 'Its MCP server is set to "approval": "always" in mcp.json: every call waits for a human.' },
            h('input', { type: 'checkbox', checked: true, disabled: true }), icon('lock', 12), 'always')
          : g ? h('label', { class: 'approve', title: 'Pause the run and ask a human before every call' },
            h('input', { type: 'checkbox', checked: !!g.approval, onChange: (e) => S.updateNode(node.id, () => { g.approval = e.target.checked; }, `tools:${node.id}`) }),
            icon('lock', 12), 'ask') : null,
          h('div', { class: 'tool-desc' }, clip(t.description.replace(/ \[MCP server "[^"]+"\]$/, ''), 110)));
    };
    fill(host,
      h('div', { class: 'tool-list' }, builtins.map(row)),
      [...byServer].map(([server, list]) => h('div', { class: 'tool-group' },
        h('div', { class: 'tool-group-head' }, h('span', { class: `dot mcp-${servers.get(server)?.status || 'ready'}` }), 'MCP · ', h('b', null, server), h('span', { class: 'hint' }, `${list.length} tool${list.length > 1 ? 's' : ''}`)),
        h('div', { class: 'tool-list' }, list.map(row)))),
      missing.length ? h('div', { class: 'banner warn' }, icon('alert', 14), `Granted but unavailable: ${missing.map((m) => m.name).join(', ')}. Its MCP server is not connected; the agent will run without it.`,
        h('button', { class: 'btn small', onClick: () => { S.updateNode(node.id, (n) => { n.config.tools = n.config.tools.filter((x) => tools.some((t) => t.name === x.name)); }, `tools:${node.id}`); render(); } }, 'Remove')) : null,
      byServer.size ? h('div', { class: 'note' }, icon('shield', 13), 'MCP tools that are not marked read-only by their server start as “ask”: every call waits for your approval.') : null,
      hasHttp ? field('Allowed hosts', input(cfg.permissions.allowedHosts, (v) => S.updateNode(node.id, (n) => { n.config.permissions.allowedHosts = v; }, `perm:${node.id}`), { placeholder: 'api.github.com, *.wikipedia.org' }), 'Comma separated. Empty = deny all. Private / loopback addresses are always blocked.') : null,
      hasMemRead ? field('Memory keys it may read', input(cfg.permissions.memoryRead, (v) => S.updateNode(node.id, (n) => { n.config.permissions.memoryRead = v; }, `perm:${node.id}`), { placeholder: '* or plan, notes*' }), 'Glob patterns. Empty = none.') : null,
      hasMemWrite ? field('Memory keys it may write', input(cfg.permissions.memoryWrite, (v) => S.updateNode(node.id, (n) => { n.config.permissions.memoryWrite = v; }, `perm:${node.id}`), { placeholder: '* or draft' }), 'Glob patterns. Empty = none.') : null,
      granted('knowledge_search') || granted('knowledge_collections') ? field('Collections it may search', input(cfg.permissions.knowledge, (v) => S.updateNode(node.id, (n) => { n.config.permissions.knowledge = v; }, `perm:${node.id}`), { placeholder: '* or product-docs, col_…' }), 'Collection names or ids, comma separated. * = all of yours. Empty = none.') : null,
      cfg.tools.some((t) => ['read_file', 'write_file', 'list_files'].includes(t.name))
        ? h('div', { class: 'note' }, icon('shield', 13), `File tools are sandboxed to ${state.meta.workspace}`) : null,
      field('Max tool calls per run', h('input', { type: 'number', min: 0, max: 50, value: cfg.permissions.maxToolCalls ?? 6, onInput: (e) => S.updateNode(node.id, (n) => { n.config.permissions.maxToolCalls = clampInt(e.target.value, 0, 50, 0); }, `perm:${node.id}`) })),
    );
  };
  render();
  return host;
}

function lastRunBox(node) {
  const box = h('div', { class: 'lastrun' });
  const render = () => {
    const st = state.run?.nodeStates[node.id];
    if (!st || st.status === 'pending') return fill(box, h('div', { class: 'hint' }, 'Run the workflow to see this node\'s output here.'));
    fill(box,
      h('div', { class: 'lr-meta' }, h('span', { class: `st st-${st.status}` }, st.status), st.durationMs != null ? fmtMs(st.durationMs) : '', st.usage ? fmtTok(st.usage) : '', st.branch ? `→ ${st.branch}` : ''),
      st.error ? h('pre', { class: 'out err' }, st.error) : st.output != null ? h('pre', { class: 'out' }, st.output) : null);
  };
  render();
  box.dataset.node = node.id;
  box._render = render;
  return box;
}

// ------------------------------------------------------------ node editors
// Collections are fetched once per page load (and on demand) only to show their names as hints.
let kbCollections = null;
function loadCollections(force = false) {
  if (!kbCollections || force) kbCollections = fetch('/api/rag/collections').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  return kbCollections;
}
function knowledgeSection(node) {
  const cfg = node.config;
  const kb = cfg.knowledge || {};
  const upd = (fn) => S.updateNode(node.id, (n) => { n.config.knowledge ||= {}; fn(n.config.knowledge); }, `kb:${node.id}`);
  const list = h('div', { class: 'hint' }, 'Loading your collections…');
  loadCollections().then((cols) => {
    list.replaceChildren(...(cols.length
      ? ['Yours: ', ...cols.flatMap((c, i) => [i ? ', ' : '', h('code', { title: `${c.id} · ${c.documentCount} documents` }, c.name)]), ' · ', h('a', { href: '/knowledge', target: '_blank' }, 'manage')]
      : ['No collections yet. ', h('a', { href: '/knowledge', target: '_blank' }, 'Upload documents'), ' first.']));
  });
  return section('Knowledge (RAG)', 'doc', [
    check('Retrieve automatically before the agent starts', kb.autoRetrieve, (v) => upd((k) => { k.autoRetrieve = v; }), 'Searches the collections with the run input and adds the best passages, numbered [S1]…, to the system prompt'),
    h('div', { class: 'row2' },
      field('Collections', input(kb.collections, (v) => upd((k) => { k.collections = v; }), { placeholder: '* or names' })),
      field('Passages', h('input', { type: 'number', min: 1, max: 20, value: kb.k ?? 5, onInput: (e) => upd((k) => { k.k = clampInt(e.target.value, 1, 20, 5); }) }))),
    list,
    h('div', { class: 'note' }, icon('shield', 13), 'For search on demand instead, grant the knowledge_search tool under Tools. Embedding and reranking cost a few credits per search.'),
  ], { open: !!kb.autoRetrieve || !!cfg.tools?.some((t) => t.name.startsWith('knowledge_')) });
}

function agentEditor(node) {
  const cfg = node.config;
  cfg.memory ||= { reads: '', writeKey: '', writeMode: 'replace' };
  return [
    section('Model', 'sparkle', [
      ...modelField(node),
      h('div', { class: 'row2' },
        field('Temperature', h('input', { type: 'number', min: 0, max: 1, step: 0.1, value: cfg.temperature ?? '', placeholder: 'default', onInput: (e) => S.updateNode(node.id, (n) => { n.config.temperature = e.target.value === '' ? null : Math.min(1, Math.max(0, Number(e.target.value) || 0)); }, `temp:${node.id}`) })),
        field('Max tokens', h('input', { type: 'number', min: 16, max: 64000, value: cfg.maxTokens ?? 2048, onInput: (e) => S.updateNode(node.id, (n) => { n.config.maxTokens = clampInt(e.target.value, 1, 128000, 2048); }, `max:${node.id}`) }))),
    ]),
    section('Instructions', 'doc', [
      field('System prompt (role)', textarea(cfg.systemPrompt, (v) => S.updateNode(node.id, (n) => { n.config.systemPrompt = v; }, `sys:${node.id}`), 5, { placeholder: 'You are a …' })),
      field('Task prompt template', textarea(cfg.prompt, (v) => S.updateNode(node.id, (n) => { n.config.prompt = v; }, `prompt:${node.id}`), 4, { placeholder: '{{inputs}}' })),
      variableChips(node.id),
    ]),
    section('Tools & permissions', 'tool', [toolsSection(node)], { count: cfg.tools?.length || 0 }),
    knowledgeSection(node),
    section('Shared memory', 'memory', [
      field('Inject into context', input(cfg.memory.reads, (v) => S.updateNode(node.id, (n) => { n.config.memory.reads = v; }, `mem:${node.id}`), { placeholder: 'plan, notes*' }), 'Keys (globs ok) added to the system prompt when present.'),
      h('div', { class: 'row2' },
        field('Save output to key', input(cfg.memory.writeKey, (v) => S.updateNode(node.id, (n) => { n.config.memory.writeKey = v; }, `mem:${node.id}`), { placeholder: 'draft' })),
        field('Mode', select(cfg.memory.writeMode || 'replace', [['replace', 'Replace'], ['append', 'Append']], (v) => S.updateNode(node.id, (n) => { n.config.memory.writeMode = v; }, `mem:${node.id}`)))),
    ]),
    section('Last run', 'trace', [lastRunBox(node)]),
  ];
}

function conditionEditor(node) {
  const cfg = node.config;
  const status = h('div', { class: 'expr-status' });
  const testOut = h('div', { class: 'test-out' });
  const sample = textarea(upstreamSample(node), () => {}, 3, { placeholder: 'Sample upstream output to test against' });
  const checkExpr = () => {
    try { parse(cfg.expression || ''); status.className = 'expr-status ok'; status.replaceChildren(icon('check', 13), 'Valid expression'); }
    catch (e) { status.className = 'expr-status bad'; status.replaceChildren(icon('alert', 13), e.message); }
  };
  const test = () => {
    try {
      const run = state.run;
      const memory = Object.fromEntries(Object.entries(run?.memory || {}).map(([k, e]) => [k, e.value]));
      const scope = buildScope({ wf: state.wf, nodeStates: run?.nodeStates || {}, memory, input: run?.input || '', upstream: [{ id: 'sample', name: 'sample', output: sample.value }] });
      const r = evaluate(parse(cfg.expression || ''), scope, CONDITION_FUNCTIONS);
      testOut.className = `test-out ${r ? 'ok' : 'no'}`;
      testOut.textContent = `→ ${r ? 'true' : 'false'}${typeof r !== 'boolean' ? `   (value: ${JSON.stringify(r)})` : ''}`;
    } catch (e) { testOut.className = 'test-out bad'; testOut.textContent = e.message; }
  };
  const exprBox = h('div', null,
    field('Expression', textarea(cfg.expression, (v) => { S.updateNode(node.id, (n) => { n.config.expression = v; }, `expr:${node.id}`); checkExpr(); }, 3, { class: 'mono', placeholder: 'num(match(output, "SCORE: *([0-9]+)")) >= 7' })),
    status,
    h('details', { class: 'ref' }, h('summary', null, 'Reference'),
      h('div', { class: 'hint' }, 'Variables: ', h('code', null, 'output'), ' (upstream text), ', h('code', null, 'json'), ' (parsed JSON), ', h('code', null, 'input'), ', ', h('code', null, 'memory.key'), ', ', h('code', null, 'nodes.slug.output'), h('br'),
        'Functions: contains, match(text, regex, group), num, len, lower, upper, trim, startsWith, endsWith, json, round, min, max, has', h('br'),
        'Operators: && || ! == != < <= > >= + - * / % ^')),
    h('div', { class: 'tester' }, field('Try it', sample), h('button', { class: 'btn small', onClick: test }, 'Evaluate'), testOut),
  );
  const llmBox = h('div', null,
    field('Yes/No question', textarea(cfg.question, (v) => S.updateNode(node.id, (n) => { n.config.question = v; }, `q:${node.id}`), 3, { placeholder: 'Is this draft ready to publish?' }), 'The model sees the question plus the upstream text and must answer YES or NO.'),
    ...modelField(node));
  const body = h('div');
  const renderMode = () => { body.replaceChildren(cfg.mode === 'llm' ? llmBox : exprBox); if (cfg.mode !== 'llm') checkExpr(); };
  renderMode();
  return [
    section('Decision', 'condition', [
      field('How to decide', select(cfg.mode || 'expression', [['expression', 'Expression (deterministic)'], ['llm', 'Ask a model (yes / no)']], (v) => { S.updateNode(node.id, (n) => { n.config.mode = v; if (v === 'llm' && !n.config.model) n.config.model = 'mock/simulator'; }, `mode:${node.id}`); renderMode(); })),
      body,
      h('div', { class: 'note' }, h('span', null, 'The upstream text passes through unchanged. Connect the ', h('b', null, '✓ true'), ' and ', h('b', null, '✗ false'), ' ports to route the flow.')),
    ]),
    section('Last run', 'trace', [lastRunBox(node)]),
  ];
}

function upstreamSample(node) {
  const up = S.upstreamNodes(node.id)[0];
  return state.run?.nodeStates[up?.id]?.output || 'SCORE: 8\nLooks good.';
}

function inputEditor(node) {
  return [
    section('Run input', 'input', [
      field('Default input', textarea(node.config.defaultInput, (v) => S.updateNode(node.id, (n) => { n.config.defaultInput = v; }, `in:${node.id}`), 5, { placeholder: 'Used when you press Run without typing anything' }), 'You can override it each time from the Run button.'),
    ]),
    section('Last run', 'trace', [lastRunBox(node)]),
  ];
}

function outputEditor(node) {
  return [
    section('Result template', 'output', [
      field('Template', textarea(node.config.template, (v) => S.updateNode(node.id, (n) => { n.config.template = v; }, `tpl:${node.id}`), 5, { class: 'mono', placeholder: '{{inputs}}' })),
      variableChips(node.id),
    ]),
    section('Last run', 'trace', [lastRunBox(node)]),
  ];
}

// ------------------------------------------------------------ edge & workflow
function edgeEditor(edge) {
  const a = S.findNode(edge.from), b = S.findNode(edge.to);
  if (edge.loop) {
    return [
      h('div', { class: 'insp-head' }, h('span', { class: 'type-badge t-condition' }, icon('condition', 15)), h('div', { class: 'insp-title' }, 'Loop'),
        h('button', { class: 'icon-btn danger', title: 'Delete loop', onClick: () => S.removeEdge(edge.id) }, icon('trash', 15))),
      h('div', { class: 'edge-info' }, h('b', null, a?.name), ' ', h('span', { class: `pill ${edge.fromPort}` }, edge.fromPort), ' ↻ back to ', h('b', null, b?.name)),
      section('Loop limit', 'runs', [
        field('Max iterations', h('input', { type: 'number', min: 1, max: 20, value: edge.maxIterations ?? 3, onInput: (e) => { const v = Math.min(20, Math.max(1, Math.floor(Number(e.target.value) || 1))); S.state.wf.edges.find((x) => x.id === edge.id).maxIterations = v; S.changed(`loop:${edge.id}`, { structure: true }); } }),
          'How many times the loop may go around (1–20). When the limit is hit the run does not fail: it exits through the condition\'s other port.'),
        h('div', { class: 'note' }, h('span', null, 'Each time the “', edge.fromPort, '” port is taken, “', b?.name, '” and everything down to “', a?.name, '” runs again. “', b?.name, '” also receives the condition\'s text (e.g. the critic\'s feedback) as an extra input. Shared memory keeps its values between passes.')),
      ]),
    ];
  }
  return [
    h('div', { class: 'insp-head' }, h('span', { class: 'type-badge t-edge' }, icon('output', 15)), h('div', { class: 'insp-title' }, 'Connection'),
      h('button', { class: 'icon-btn danger', title: 'Delete connection', onClick: () => S.removeEdge(edge.id) }, icon('trash', 15))),
    h('div', { class: 'edge-info' }, h('b', null, a?.name), ' ', edge.fromPort !== 'out' ? h('span', { class: `pill ${edge.fromPort}` }, edge.fromPort) : null, ' → ', h('b', null, b?.name)),
    h('div', { class: 'note' }, 'Output of the source flows into the target. Press ⌫ to delete.'),
  ];
}

function workflowEditor() {
  const wf = state.wf;
  const issues = h('div', { class: 'issues' });
  const renderIssues = () => {
    const { errors, warnings } = state.validation;
    fill(issues,
      !errors.length && !warnings.length ? h('div', { class: 'ok-line' }, icon('check', 14), 'No issues — ready to run') : null,
      ...errors.map((e) => issueRow(e, 'error')), ...warnings.map((e) => issueRow(e, 'warn')));
  };
  issues._render = renderIssues;
  renderIssues();
  const agents = wf.nodes.filter((n) => n.type === 'agent');
  return [
    h('div', { class: 'insp-head' }, h('span', { class: 'type-badge t-wf' }, icon('settings', 15)), h('div', { class: 'insp-title' }, 'Workflow')),
    section('Overview', 'doc', [
      field('Description', textarea(wf.description, (v) => S.updateWorkflow((w) => { w.description = v; }, 'desc'), 3, { placeholder: 'What does this workflow do?' })),
      h('div', { class: 'stats' }, stat(wf.nodes.length, 'nodes'), stat(wf.edges.length, 'edges'), stat(agents.length, 'agents')),
    ]),
    section('Validation', 'check', [issues]),
    section('Execution', 'settings', [
      field('When a node fails', select(wf.settings?.onError || 'stop', [['stop', 'Stop the whole run'], ['continue', 'Skip its branch, keep going']], (v) => S.updateWorkflow((w) => { w.settings.onError = v; }, 'onerr'))),
      field('Max parallel nodes', h('input', { type: 'number', min: 1, max: 16, value: wf.settings?.maxParallel ?? 4, onInput: (e) => S.updateWorkflow((w) => { w.settings.maxParallel = clampInt(e.target.value, 1, 64, 1); }, 'par') })),
      field('Token budget per run', h('input', { type: 'number', min: 0, step: 1000, placeholder: 'No limit', value: wf.settings?.maxRunTokens || '', onInput: (e) => S.updateWorkflow((w) => { w.settings.maxRunTokens = clampInt(e.target.value, 0, Number.MAX_SAFE_INTEGER, 0); }, 'budget') }),
        'Input + output tokens across every model call. When it is used up the run stops and is marked failed.'),
      field('When an answer is cut off', select(wf.settings?.onTruncation || 'warn', [['warn', 'Keep the partial answer, warn'], ['fail', 'Fail the node']], (v) => S.updateWorkflow((w) => { w.settings.onTruncation = v; }, 'trunc')),
        'Happens when a model reaches the agent’s “Max tokens”. A cut-off tool call is never executed.'),
      field('Set model for all agents', select('', [['', 'Choose…'], ...state.meta.models.map((m) => [m.id, `${m.label}${m.available ? '' : ' (no key)'}`])], (v) => {
        if (!v) return;
        S.updateWorkflow((w) => { for (const n of w.nodes) if (n.type === 'agent') n.config.model = v; }, 'allmodels');
        toast(`${agents.length} agent(s) now use ${v}`);
      }), 'Handy for switching the examples from the Simulator to Claude.'),
    ]),
    mcpSection(),
    section('Shortcuts', 'sparkle', [
      h('div', { class: 'kbd-list' },
        [['⌘/Ctrl + Enter', 'Run'], ['⌘/Ctrl + Z / ⇧Z', 'Undo / redo'], ['⌘/Ctrl + D', 'Duplicate node'], ['⌫ / Delete', 'Delete selection'], ['Scroll', 'Pan'], ['⌘/Ctrl + Scroll', 'Zoom']]
          .map(([k, v]) => h('div', null, h('kbd', null, k), v)))], { open: false }),
  ];
}

const stat = (n, label) => h('div', { class: 'stat' }, h('b', null, n), label);

function mcpSection() {
  const m = state.meta.mcp || { servers: [], errors: [] };
  const file = (m.configFile || 'mcp.json').split(/[\\/]/).pop();
  let busy = false;
  const reload = async (e) => {
    if (busy) return;
    busy = true;
    e.currentTarget.disabled = true;
    try { await api.reloadMcp(); await S.refreshMeta(); toast('MCP servers reloaded'); }
    catch (err) { toast(err.message, 'error'); }
    finally { busy = false; }
  };
  const rows = m.servers.map((s) => h('div', { class: `mcp-row s-${s.status}` },
    h('div', { class: 'mcp-top' }, h('span', { class: `dot mcp-${s.status}` }), h('b', null, s.name),
      h('span', { class: 'hint' }, s.status === 'ready' ? `${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}` : s.status),
      s.approval === 'always' ? h('span', { class: 'risk r-write', title: '"approval": "always" in mcp.json — every call asks a human' }, 'always ask') : null),
    h('div', { class: 'mcp-target mono', title: s.target }, s.transport === 'http' ? `HTTP · ${s.target}` : clip(s.target, 60)),
    s.error ? h('div', { class: 'mcp-err' }, s.error) : null));
  return section('MCP servers', 'tool', [
    rows.length ? h('div', { class: 'mcp-list' }, rows) : h('div', { class: 'hint' }, 'No MCP servers configured.'),
    ...(m.errors || []).map((e) => h('div', { class: 'banner bad' }, icon('alert', 14), e)),
    h('div', { class: 'note' }, icon('shield', 13), h('span', null, 'Servers are configured only in ', h('code', null, file), ' on the server machine (see ', h('code', null, 'mcp.example.json'), '), never in a workflow, so importing a workflow cannot start programs. Grant their tools per agent like built-in tools.')),
    h('button', { class: 'btn small', onClick: reload }, icon('runs', 13), `Reload ${file}`),
  ], { count: m.servers.length || undefined });
}
function issueRow(i, kind) {
  return h('button', { class: `issue ${kind}`, onClick: () => i.nodeId && S.select({ type: 'node', id: i.nodeId }) },
    icon(kind === 'error' ? 'alert' : 'alert', 13), h('span', null, i.nodeId ? h('b', null, `${S.findNode(i.nodeId)?.name}: `) : null, i.message));
}

// ------------------------------------------------------------ mount
export function mountInspector(root) {
  const render = () => {
    const sel = state.selection;
    let kids;
    let head = null;
    if (!state.wf) kids = [];
    else if (sel?.type === 'node' && S.findNode(sel.id)) {
      const node = S.findNode(sel.id);
      head = nameField(node);
      kids = node.type === 'agent' ? agentEditor(node) : node.type === 'condition' ? conditionEditor(node) : node.type === 'input' ? inputEditor(node) : outputEditor(node);
    } else if (sel?.type === 'edge' && S.findEdge(sel.id)) kids = edgeEditor(S.findEdge(sel.id));
    else kids = workflowEditor();
    root.replaceChildren(h('div', { class: 'insp-scroll' }, head, ...kids));
    root.scrollTop = 0;
  };
  root.addEventListener('focusin', (e) => { if (e.target.matches('textarea')) lastTextarea = e.target; });
  S.on('selection', render);
  S.on('wf:loaded', render);
  S.on('meta', render);
  S.on('wf:structure', () => { if (!state.selection) render(); });
  // keep live bits fresh without re-rendering forms (which would steal focus)
  const refreshLive = () => {
    root.querySelectorAll('.lastrun').forEach((b) => b._render?.());
    root.querySelectorAll('.issues').forEach((b) => b._render?.());
  };
  S.on('validation', refreshLive);
  S.on('run:event', (ev) => { if (ev.type.startsWith('node.') || ev.type === 'run.end') refreshLive(); });
  S.on('run:reset', refreshLive);
  S.on('run:end', refreshLive);
  render();
}
