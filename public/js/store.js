// Application state, mutations, undo/redo and autosave.
import * as api from './api.js';
import { debounce } from './util.js';
import { uid, validateWorkflow, wouldCreateCycle, emptyWorkflow, canLoop, DEFAULT_LOOP_MAX } from '/shared/graph.js';

// ---- tiny pub/sub
const listeners = {};
export const on = (ev, fn) => { (listeners[ev] ||= new Set()).add(fn); return () => listeners[ev].delete(fn); };
export const emit = (ev, ...args) => listeners[ev]?.forEach((fn) => { try { fn(...args); } catch (e) { console.error(`listener for ${ev}`, e); } });

export const state = {
  meta: null,
  workflows: [],
  wf: null,
  selection: null, // {type:'node'|'edge', id}
  validation: { errors: [], warnings: [] },
  saveState: 'saved', // saved | saving | dirty | error
  run: null, // see run.js
};

// ---- validation
export function revalidate() {
  const models = new Map((state.meta?.models || []).map((m) => [m.id, m.available]));
  const toolNames = new Set((state.meta?.tools || []).map((t) => t.name));
  state.validation = validateWorkflow(state.wf, {
    modelAvailable: (id) => (models.has(id) ? models.get(id) : undefined),
    toolAvailable: state.meta ? (n) => toolNames.has(n) : undefined,
  });
  emit('validation');
}

/** Re-read server metadata (models, tools incl. MCP, MCP server status). */
export async function refreshMeta() {
  state.meta = await api.meta();
  if (state.wf) revalidate();
  emit('meta');
}

// ---- undo / redo (snapshots of the workflow JSON, coalesced by key)
const hist = { undo: [], redo: [], snap: '', key: '', t: 0 };

function resetHistory() {
  hist.undo = []; hist.redo = []; hist.snap = JSON.stringify(state.wf); hist.key = ''; hist.t = 0;
}

/** Call after ANY change to state.wf. `key` coalesces rapid edits (typing, dragging) into one undo step. */
export function changed(key = 'edit', { structure = false, nodeId = null } = {}) {
  const now = Date.now();
  if (key !== hist.key || now - hist.t > 1000) {
    hist.undo.push(hist.snap);
    if (hist.undo.length > 80) hist.undo.shift();
    hist.redo = [];
  }
  hist.key = key; hist.t = now; hist.snap = JSON.stringify(state.wf);
  revalidate();
  if (structure) emit('wf:structure'); else if (nodeId) emit('node:changed', nodeId); else emit('wf:changed');
  emit('history');
  scheduleSave();
}

function restore(snap) {
  state.wf = JSON.parse(snap);
  hist.snap = snap; hist.key = ''; hist.t = 0;
  if (state.selection && !findSelection()) state.selection = null;
  revalidate();
  emit('wf:structure'); emit('selection'); emit('history');
  scheduleSave();
}
export function undo() { if (!hist.undo.length) return; hist.redo.push(hist.snap); restore(hist.undo.pop()); }
export function redo() { if (!hist.redo.length) return; hist.undo.push(hist.snap); restore(hist.redo.pop()); }
export const canUndo = () => hist.undo.length > 0;
export const canRedo = () => hist.redo.length > 0;

// ---- autosave
const doSave = debounce(async () => {
  const wf = state.wf;
  if (!wf) return;
  try {
    await api.saveWorkflow(wf);
    if (state.wf === wf) setSave('saved');
    // keep the sidebar list names fresh
    const item = state.workflows.find((w) => w.id === wf.id);
    if (item) { item.name = wf.name; item.nodeCount = wf.nodes.length; emit('workflows'); }
  } catch (e) { console.error(e); setSave('error'); }
}, 500);
function scheduleSave() { setSave('dirty'); doSave(); }
function setSave(s) { state.saveState = s; emit('save'); }
export const flushSave = () => doSave.flush();
export const cancelSave = () => doSave.cancel();

// ---- loading
export async function init() {
  state.meta = await api.meta();
  state.workflows = await api.listWorkflows();
  emit('meta');
  const last = localStorage.getItem('pravah.last');
  const id = state.workflows.find((w) => w.id === last)?.id || state.workflows[0]?.id;
  if (id) await openWorkflow(id); else await newWorkflow();
}

export async function openWorkflow(id) {
  flushSave();
  state.wf = await api.getWorkflow(id);
  state.selection = null;
  state.run = null;
  try { localStorage.setItem('pravah.last', id); } catch { /* storage may be unavailable */ }
  resetHistory(); revalidate(); setSave('saved');
  emit('wf:loaded'); emit('selection'); emit('run:reset'); emit('history'); emit('workflows');
}

export async function newWorkflow(name) {
  const wf = await api.createWorkflow(emptyWorkflow(name || 'Untitled workflow'));
  state.workflows = await api.listWorkflows();
  await openWorkflow(wf.id);
}

export async function duplicateWorkflow() {
  const copy = structuredClone(state.wf);
  copy.name = `${copy.name} (copy)`;
  const wf = await api.createWorkflow(copy);
  state.workflows = await api.listWorkflows();
  await openWorkflow(wf.id);
}

export async function importWorkflow(obj) {
  const wf = await api.createWorkflow(obj);
  state.workflows = await api.listWorkflows();
  await openWorkflow(wf.id);
}

export async function removeWorkflow() {
  const id = state.wf.id;
  cancelSave(); // a pending autosave must not resurrect the workflow we are deleting
  await api.deleteWorkflow(id);
  state.wf = null;
  state.workflows = await api.listWorkflows();
  if (state.workflows.length) await openWorkflow(state.workflows[0].id); else await newWorkflow();
}

// ---- selection
export const findNode = (id) => state.wf?.nodes.find((n) => n.id === id);
export const findEdge = (id) => state.wf?.edges.find((e) => e.id === id);
function findSelection() {
  const s = state.selection;
  if (!s) return null;
  return s.type === 'node' ? findNode(s.id) : findEdge(s.id);
}
export function select(sel) {
  if (state.selection?.id === sel?.id && state.selection?.type === sel?.type) return;
  state.selection = sel;
  emit('selection');
}

// ---- graph mutations
export const AGENT_DEFAULTS = () => ({
  model: state.meta?.models.find((m) => m.available && m.provider !== 'mock')?.id || 'mock/simulator',
  systemPrompt: '', prompt: '{{inputs}}', temperature: null, maxTokens: 2048,
  tools: [], permissions: { allowedHosts: '', maxToolCalls: 6, memoryRead: '', memoryWrite: '' },
  memory: { reads: '', writeKey: '', writeMode: 'replace' },
});

const DEFAULT_NAMES = { input: 'Input', agent: 'Agent', condition: 'Condition', output: 'Output' };

export function addNode(type, x, y, preset = {}) {
  const base = DEFAULT_NAMES[type];
  const taken = new Set(state.wf.nodes.map((n) => n.name));
  let name = preset.name || base;
  for (let i = 2; taken.has(name); i++) name = `${preset.name || base} ${i}`;
  const config =
    type === 'agent' ? { ...AGENT_DEFAULTS(), ...(preset.config || {}) }
    : type === 'condition' ? { mode: 'expression', expression: 'contains(output, "yes")', question: '', model: 'mock/simulator', ...(preset.config || {}) }
    : type === 'output' ? { template: '{{inputs}}', ...(preset.config || {}) }
    : { defaultInput: '', ...(preset.config || {}) };
  const node = { id: uid(type.slice(0, 3)), type, name, x: Math.round(x), y: Math.round(y), config };
  state.wf.nodes.push(node);
  state.selection = { type: 'node', id: node.id };
  changed('add-node', { structure: true });
  emit('selection');
  return node;
}

export function removeNode(id) {
  state.wf.nodes = state.wf.nodes.filter((n) => n.id !== id);
  state.wf.edges = state.wf.edges.filter((e) => e.from !== id && e.to !== id);
  if (state.selection?.id === id) state.selection = null;
  changed('remove-node', { structure: true });
  emit('selection');
}

export function duplicateNode(id) {
  const n = findNode(id);
  if (!n) return;
  const copy = addNode(n.type, n.x + 40, n.y + 60, { name: n.name, config: structuredClone(n.config) });
  return copy;
}

export function addEdge(from, fromPort, to) {
  const wf = state.wf;
  const a = findNode(from), b = findNode(to);
  if (!a || !b) return { ok: false, reason: 'Unknown node' };
  if (from === to) return { ok: false, reason: 'A node cannot connect to itself' };
  if (b.type === 'input') return { ok: false, reason: 'Input nodes cannot receive connections' };
  if (a.type === 'output') return { ok: false, reason: 'Output nodes have no outgoing connections' };
  if (wf.edges.some((e) => e.from === from && e.to === to && e.fromPort === fromPort)) return { ok: false, reason: 'Already connected' };
  let loop = false;
  if (wouldCreateCycle(wf, from, to)) {
    // Going backwards is only allowed as a loop owned by a Condition.
    if (!canLoop(wf, from, to)) {
      return { ok: false, reason: a.type === 'condition' ? 'A loop must go back to a node upstream of the condition' : 'That would create a cycle — only a Condition can loop back (use its ✗ false port)' };
    }
    if (wf.edges.some((e) => e.loop && e.from === from && (e.fromPort || 'true') === fromPort)) return { ok: false, reason: `The “${fromPort}” port already loops back somewhere` };
    loop = true;
  }
  const edge = { id: uid('e'), from, fromPort, to, ...(loop ? { loop: true, maxIterations: DEFAULT_LOOP_MAX } : {}) };
  wf.edges.push(edge);
  state.selection = { type: 'edge', id: edge.id };
  changed('add-edge', { structure: true });
  emit('selection');
  return { ok: true, edge, loop };
}

export function removeEdge(id) {
  state.wf.edges = state.wf.edges.filter((e) => e.id !== id);
  if (state.selection?.id === id) state.selection = null;
  changed('remove-edge', { structure: true });
  emit('selection');
}

export function moveNode(id, x, y) {
  const n = findNode(id);
  if (!n) return;
  n.x = Math.round(x); n.y = Math.round(y);
  emit('node:moved', id);
}
export const commitMove = () => changed('move');

/** Mutate a node via callback; refreshes just that node on the canvas. */
export function updateNode(id, fn, key) {
  const n = findNode(id);
  if (!n) return;
  fn(n);
  changed(key || `node:${id}`, { nodeId: id });
}

export function updateWorkflow(fn, key = 'wf-meta') {
  fn(state.wf);
  changed(key);
  emit('wf:meta');
}

// ---- helpers the UI needs
export function upstreamNodes(id) {
  return state.wf.edges.filter((e) => e.to === id).map((e) => findNode(e.from)).filter(Boolean);
}
