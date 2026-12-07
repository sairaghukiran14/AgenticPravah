// Workflow graph model helpers + validation. Shared by server and browser.
import { checkShape } from './schema.js';
import { parse, ExprError } from './expr.js';

export const NODE_TYPES = ['input', 'agent', 'condition', 'output'];

export const uid = (prefix = 'n') =>
  `${prefix}_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;

export function incoming(wf, id) { return wf.edges.filter((e) => e.to === id); }
export function outgoing(wf, id) { return wf.edges.filter((e) => e.from === id); }

// ---- loops: a "loop edge" runs backwards from a Condition's port to an upstream node.
// The forward graph (everything that is not a loop edge) must stay acyclic.
export const DEFAULT_LOOP_MAX = 3;
export const MAX_LOOP_LIMIT = 20;
export const forwardEdges = (wf) => wf.edges.filter((e) => !e.loop);
export const loopEdges = (wf) => wf.edges.filter((e) => e.loop);
export const loopLimit = (e) => Math.min(MAX_LOOP_LIMIT, Math.max(1, Math.floor(Number(e.maxIterations) || DEFAULT_LOOP_MAX)));

/** ids reachable from `start` along forward edges (including start) */
export function reachable(wf, start, reverse = false) {
  const seen = new Set();
  const stack = [start];
  const edges = forwardEdges(wf);
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of edges) {
      if (!reverse && e.from === id) stack.push(e.to);
      if (reverse && e.to === id) stack.push(e.from);
    }
  }
  return seen;
}

/** The loop body for a loop edge: target -> ... -> condition (all forward paths between them). */
export function loopBody(wf, edge) {
  const down = reachable(wf, edge.to);
  const up = reachable(wf, edge.from, true);
  return new Set([...down].filter((id) => up.has(id)));
}

/** Can `from` (a condition) legally loop back to `to`? (to must be upstream of from) */
export function canLoop(wf, from, to) {
  const a = wf.nodes.find((n) => n.id === from);
  return !!a && a.type === 'condition' && from !== to && reachable(wf, to).has(from);
}

/** Kahn's algorithm. Returns node ids in topological order, or null if there is a cycle. */
export function topoOrder(wf) {
  const indeg = new Map(wf.nodes.map((n) => [n.id, 0]));
  for (const e of forwardEdges(wf)) if (indeg.has(e.to) && indeg.has(e.from)) indeg.set(e.to, indeg.get(e.to) + 1);
  const queue = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const e of forwardEdges(wf)) {
      if (e.from !== id || !indeg.has(e.to)) continue;
      indeg.set(e.to, indeg.get(e.to) - 1);
      if (indeg.get(e.to) === 0) queue.push(e.to);
    }
  }
  return order.length === wf.nodes.length ? order : null;
}

/** Would adding from -> to create a cycle? (i.e. is `from` reachable from `to`) */
export function wouldCreateCycle(wf, from, to) {
  if (from === to) return true;
  const seen = new Set();
  const stack = [to];
  while (stack.length) {
    const id = stack.pop();
    if (id === from) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of forwardEdges(wf)) if (e.from === id) stack.push(e.to);
  }
  return false;
}

/**
 * Validate a workflow. Returns { errors: [{nodeId?, message}], warnings: [...] }.
 * opts.modelAvailable(modelId) -> boolean | undefined  (optional)
 */
export function validateWorkflow(wf, opts = {}) {
  const errors = [];
  const warnings = [];
  const err = (message, nodeId) => errors.push({ message, nodeId });
  const warn = (message, nodeId) => warnings.push({ message, nodeId });

  // Shape first: wrong types would otherwise surface as confusing failures mid-run.
  const shape = checkShape(wf);
  if (shape.length) return { errors: shape, warnings };
  const ids = new Set(wf.nodes.map((n) => n.id));
  if (ids.size !== wf.nodes.length) err('Duplicate node ids');

  if (!wf.nodes.some((n) => n.type === 'input')) err('Add an Input node — it is where a run starts.');
  if (!wf.nodes.some((n) => n.type === 'output')) warn('No Output node: the last finished node will be used as the result.');

  for (const e of wf.edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) err(`Edge ${e.id} points to a missing node`);
  }
  if (topoOrder(wf) === null) err('The graph contains a cycle. Only a Condition may loop back — use its loop edge for that.');

  // loop edges: only from a Condition, to a node upstream of it
  const nodeById = new Map(wf.nodes.map((n) => [n.id, n]));
  const loopsByPort = new Map();
  for (const e of loopEdges(wf)) {
    const from = nodeById.get(e.from), to = nodeById.get(e.to);
    if (!from || !to) continue;
    if (from.type !== 'condition') err('Only a Condition can loop back to an earlier node.', e.from);
    else if (to.type === 'input') err('A loop cannot go back into the Input node.', e.from);
    else if (!reachable(wf, e.to).has(e.from)) err(`Loop target "${to.name}" must be upstream of "${from.name}".`, e.from);
    const key = `${e.from}:${e.fromPort || 'true'}`;
    loopsByPort.set(key, (loopsByPort.get(key) || 0) + 1);
    if (Number(e.maxIterations) > MAX_LOOP_LIMIT) warn(`Loop limit is capped at ${MAX_LOOP_LIMIT} iterations.`, e.from);
  }
  for (const [key, n] of loopsByPort) if (n > 1) warn('A port can only loop to one node; extra loop edges are ignored.', key.split(':')[0]);

  const seenNames = new Map();
  for (const n of wf.nodes) {
    const cfg = n.config || {};
    const ins = incoming(wf, n.id).filter((e) => !e.loop);
    const outs = outgoing(wf, n.id);
    const nm = (n.name || '').trim().toLowerCase();
    if (seenNames.has(nm)) warn(`Name "${n.name}" is used more than once; templates reference nodes by name.`, n.id);
    seenNames.set(nm, true);

    if (n.type === 'input' && ins.length) err('Input nodes cannot have incoming edges.', n.id);
    if (n.type === 'input' && !outs.length) warn('Input is not connected to anything.', n.id);
    if (n.type === 'output' && !ins.length) warn('Output has nothing connected to it.', n.id);
    if (n.type === 'agent') {
      if (!cfg.model) err('Choose a model.', n.id);
      else if (opts.modelAvailable && opts.modelAvailable(cfg.model) === false) {
        warn(`Model "${cfg.model}" is not available (missing API key?).`, n.id);
      }
      if (!ins.length) warn('Agent has no inputs; it will only see the run input.', n.id);
      if (!outs.length) warn('Agent output is not connected to anything.', n.id);
      const tools = (cfg.tools || []).map((t) => t.name);
      if (opts.toolAvailable) {
        for (const t of tools) {
          if (opts.toolAvailable(t) === false) {
            warn(t.startsWith('mcp__') ? `Tool "${t}" is not available — its MCP server is not connected or no longer offers it.` : `Tool "${t}" does not exist.`, n.id);
          }
        }
      }
      if (tools.includes('http_fetch') && !String(cfg.permissions?.allowedHosts || '').trim()) {
        warn('http_fetch is enabled but no allowed hosts are set — every request will be denied.', n.id);
      }
    }
    if (n.type === 'condition') {
      if ((cfg.mode || 'expression') === 'expression') {
        try { parse(cfg.expression || ''); } catch (e) {
          err(e instanceof ExprError ? `Expression: ${e.message}` : 'Bad expression', n.id);
        }
      } else if (!String(cfg.question || '').trim()) {
        err('Write the yes/no question the model should answer.', n.id);
      }
      if (!ins.length) err('Condition needs an input to evaluate.', n.id);
      const ports = new Set(outs.map((e) => e.fromPort));
      if (!ports.has('true') && !ports.has('false')) warn('Neither branch is connected.', n.id);
      else if (!ports.has('true') || !ports.has('false')) warn(`The "${ports.has('true') ? 'false' : 'true'}" branch is not connected; that path will simply end.`, n.id);
      const looped = outs.filter((e) => e.loop);
      if (looped.length && outs.some((e) => !e.loop && e.fromPort === looped[0].fromPort)) {
        warn('The looping port also has a forward connection; while looping, only the loop is followed.', n.id);
      }
    }
  }
  return { errors, warnings };
}

export function emptyWorkflow(name = 'Untitled workflow') {
  const inId = uid('in');
  const outId = uid('out');
  return {
    id: uid('wf'),
    name,
    description: '',
    settings: { memoryScope: 'run', onError: 'stop', maxParallel: 4 },
    seedMemory: {},
    nodes: [
      { id: inId, type: 'input', name: 'Input', x: 80, y: 160, config: { defaultInput: '' } },
      { id: outId, type: 'output', name: 'Result', x: 560, y: 160, config: { template: '{{inputs}}' } },
    ],
    edges: [{ id: uid('e'), from: inId, fromPort: 'out', to: outId }],
  };
}
