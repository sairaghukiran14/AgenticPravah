// Shared helpers for building the variable scope seen by prompt templates and
// condition expressions. Used by the engine (server) and the inspector (browser).

export const slugify = (s) =>
  String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'node';

/** Map node id -> unique slug derived from its name. */
export function nodeSlugs(wf) {
  const used = new Map();
  const out = {};
  for (const n of wf.nodes) {
    const base = slugify(n.name);
    const count = used.get(base) || 0;
    used.set(base, count + 1);
    out[n.id] = count ? `${base}_${count + 1}` : base;
  }
  return out;
}

/** Pull a JSON value out of free-form model text (handles ```json fences). */
export function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  const candidates = [t];
  if (fence) candidates.unshift(fence[1].trim());
  const first = t.search(/[{[]/);
  if (first > 0) candidates.push(t.slice(first));
  for (const c of candidates) {
    try { return JSON.parse(c); } catch { /* keep trying */ }
  }
  return null;
}

/**
 * Scope visible to expressions / templates.
 *  upstream: [{id, name, output}] of the active incoming edges
 *  nodeStates: {id: {status, output}}
 *  memory: plain {key: value}
 */
export function buildScope({ wf, nodeStates = {}, memory = {}, input = '', upstream = [] }) {
  const slugs = nodeSlugs(wf);
  const nodes = {};
  for (const n of wf.nodes) {
    const st = nodeStates[n.id];
    nodes[slugs[n.id]] = { output: st?.output ?? '', status: st?.status ?? 'pending' };
  }
  const prev = upstream.length ? upstream[0].output ?? '' : '';
  const inputsText =
    upstream.length <= 1
      ? prev
      : upstream.map((u) => `### From ${u.name}\n${u.output ?? ''}`).join('\n\n');
  return {
    input,
    prev,
    output: prev,
    json: tryParseJson(prev),
    memory,
    nodes,
    inputsText,
  };
}

const safeGet = (o, k) => {
  if (o == null || typeof o !== 'object') return undefined;
  if (k === '__proto__' || k === 'constructor' || k === 'prototype') return undefined;
  return Object.hasOwn(o, k) ? o[k] : undefined;
};

/** Replace {{path.to.value}} with scope values. `inputs` resolves to the labelled upstream text. */
export function renderTemplate(tpl, scope) {
  const vars = { ...scope, inputs: scope.inputsText };
  return String(tpl ?? '').replace(/\{\{\s*([\w$.\-]+)\s*\}\}/g, (_, path) => {
    let v = vars;
    for (const part of path.split('.')) v = safeGet(v, part);
    if (v == null) return '';
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
}
