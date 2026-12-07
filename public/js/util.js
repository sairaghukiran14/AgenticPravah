// Small DOM helpers (no framework).

/** h('div', {class:'x', onClick: fn}, child, [children], 'text') */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (['value', 'checked', 'disabled', 'selected', 'indeterminate'].includes(k)) el[k] = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v);
  }
  append(el, kids);
  return el;
}

/** Replace an element's children, ignoring null/false (unlike replaceChildren, which would print "null"). */
export function fill(el, ...kids) {
  el.replaceChildren();
  append(el, kids);
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.flush = (...a) => { clearTimeout(t); fn(...a); };
  d.cancel = () => clearTimeout(t);
  return d;
}

export const fmtMs = (ms) => (ms == null ? '' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`);
export const fmtTok = (u) => (u && (u.input || u.output) ? `${u.input + u.output} tok` : '');
export const clip = (s, n = 80) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
export const pretty = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

// ---- icons (24x24 stroke icons)
const ICONS = {
  play: ['M7 4v16l13-8z', true], stop: ['M6 6h12v12H6z', true],
  plus: 'M12 5v14M5 12h14', x: 'M6 6l12 12M18 6L6 18', check: 'M5 12l5 5 9-10',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3', redo: 'M15 14l5-5-5-5M20 9H10a6 6 0 000 12h3',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  zoomin: 'M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-4.3-4.3M11 8v6M8 11h6',
  zoomout: 'M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-4.3-4.3M8 11h6',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14', upload: 'M12 16V5M7 9l5-5 5 5M5 20h14',
  copy: 'M9 9h11v11H9zM5 15V4h11', lock: 'M6 11h12v9H6zM8 11V8a4 4 0 018 0v3',
  alert: 'M12 4l9 16H3zM12 10v4M12 17v.5', chevron: 'M6 9l6 6 6-6',
  input: 'M3 12h11M10 7l5 5-5 5M20 4v16', output: 'M4 4v16M8 12h12M16 7l5 5-5 5',
  agent: 'M5 8h14v10H5zM12 4v4M9.5 13h.01M14.5 13h.01M3 12v2M21 12v2',
  condition: 'M12 3l9 9-9 9-9-9zM9 12h6',
  memory: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
  tool: 'M15 6a4 4 0 00-5 5L4 17l3 3 6-6a4 4 0 005-5l-3 3-2-2z',
  trace: 'M3 12h4l3-8 4 16 3-8h4', settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6',
  runs: 'M12 7v5l3 2M21 12a9 9 0 11-3-6.7M21 4v4h-4',
  doc: 'M7 3h8l4 4v14H7zM15 3v4h4M10 12h6M10 16h6', sparkle: 'M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z',
  dup: 'M8 8h12v12H8zM4 16V4h12', shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
};

export function icon(name, size = 16) {
  const def = ICONS[name];
  const [d, filled] = Array.isArray(def) ? def : [def, false];
  return svg('svg', {
    viewBox: '0 0 24 24', width: size, height: size, class: 'icon',
    fill: filled ? 'currentColor' : 'none', stroke: filled ? 'none' : 'currentColor',
    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, svg('path', { d }));
}

let toastTimer;
export function toast(msg, kind = 'info') {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = h('div', { class: `toast ${kind}` }, msg);
  host.append(el);
  clearTimeout(toastTimer);
  setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3000);
}
