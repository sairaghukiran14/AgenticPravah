// The node-graph editor: pan/zoom world, draggable nodes, port-to-port connections.
import { h, svg, icon, fmtMs, fmtTok, clip, toast } from './util.js';
import * as S from './store.js';

const { state } = S;
export const NODE_W = 240;
const HEAD_H = 46;
const ROW_H = 30;
const SNAP = 10;

export function portPos(node, port) {
  const x = node.x + (port === 'in' ? 0 : NODE_W);
  let y = node.y + HEAD_H / 2;
  if (node.type === 'condition' && port !== 'in') y = node.y + HEAD_H + ROW_H / 2 + (port === 'false' ? ROW_H : 0);
  return { x, y };
}

/** Back edge: leaves the right side, swings below both nodes and re-enters the target from the left. */
const loopGeometry = (a, b) => {
  const drop = Math.max(a.y, b.y) + 110;
  const c1 = { x: a.x + 90, y: drop }, c2 = { x: b.x - 90, y: drop };
  return {
    d: `M${a.x},${a.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${b.x},${b.y}`,
    mid: { x: (a.x + 3 * c1.x + 3 * c2.x + b.x) / 8, y: (a.y + 3 * c1.y + 3 * c2.y + b.y) / 8 },
  };
};

const edgePath = (a, b) => {
  const dx = Math.max(50, Math.abs(b.x - a.x) * 0.5);
  return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
};

const TYPE_LABEL = { input: 'Input', agent: 'Agent', condition: 'Condition', output: 'Output' };

export class Canvas {
  constructor(root) {
    this.root = root;
    this.view = { x: 60, y: 60, k: 1 };
    this.els = new Map(); // node id -> element
    this.world = h('div', { class: 'world' });
    this.edgeLayer = svg('svg', { class: 'edges' });
    this.edgeLayer.append(
      svg('defs', null,
        svg('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
          svg('path', { d: 'M0,1 L10,5 L0,9 z', class: 'arrow-head' }))),
    );
    this.edgeGroup = svg('g');
    this.tempPath = svg('path', { class: 'edge-temp', d: '' });
    this.edgeLayer.append(this.edgeGroup, this.tempPath);
    this.nodeLayer = h('div', { class: 'nodes' });
    this.world.append(this.edgeLayer, this.nodeLayer);
    this.hint = h('div', { class: 'canvas-hint' }, 'Drag a node from the left, or click one to add it.');
    this.controls = this.buildControls();
    root.append(this.world, this.hint, this.controls);

    this.bindEvents();
    S.on('wf:loaded', () => { this.rebuild(); this.fit(); });
    S.on('wf:structure', () => this.rebuild());
    S.on('wf:changed', () => this.rebuild());
    S.on('node:changed', (id) => { this.refreshNode(id); this.renderEdges(); });
    S.on('node:moved', (id) => { this.positionNode(id); this.renderEdges(); });
    S.on('selection', () => this.applySelection());
    S.on('validation', () => this.applyValidation());
    S.on('run:reset', () => this.applyRun());
    S.on('run:event', (ev) => this.onRunEvent(ev));
    S.on('run:end', () => this.applyRun());
    this.rebuild();
  }

  // ------------------------------------------------------------ rendering
  rebuild() {
    const wf = state.wf;
    if (!wf) return;
    const ids = new Set(wf.nodes.map((n) => n.id));
    for (const [id, el] of this.els) if (!ids.has(id)) { el.remove(); this.els.delete(id); }
    for (const n of wf.nodes) {
      if (!this.els.has(n.id)) {
        const el = h('div', { class: `node node-${n.type}`, dataset: { id: n.id } });
        el.addEventListener('pointerdown', (e) => this.onNodePointerDown(e, n.id));
        this.nodeLayer.append(el);
        this.els.set(n.id, el);
      }
      this.refreshNode(n.id);
    }
    this.hint.style.display = wf.nodes.length ? 'none' : 'block';
    this.renderEdges();
    this.applySelection();
    this.applyValidation();
  }

  positionNode(id) {
    const n = S.findNode(id);
    const el = this.els.get(id);
    if (n && el) { el.style.left = `${n.x}px`; el.style.top = `${n.y}px`; }
  }

  refreshNode(id) {
    const n = S.findNode(id);
    const el = this.els.get(id);
    if (!n || !el) return;
    this.positionNode(id);
    el.className = el.className.replace(/\bst-\w+/g, '').trim();
    const st = state.run?.nodeStates[id];
    el.dataset.status = st?.status || 'idle';
    el.classList.toggle('selected', state.selection?.type === 'node' && state.selection.id === id);
    const cfg = n.config || {};
    const head = h('div', { class: 'node-head' },
      h('span', { class: 'node-icon' }, icon(n.type, 15)),
      h('span', { class: 'node-title', title: n.name }, n.name),
      h('span', { class: 'node-type' }, TYPE_LABEL[n.type]),
      h('span', { class: 'status-dot', title: st?.status || '' }),
    );
    const body = h('div', { class: 'node-body' });
    if (n.type === 'agent') {
      const model = (state.meta?.models || []).find((m) => m.id === cfg.model);
      body.append(h('div', { class: 'model-line' },
        h('span', { class: 'mono' }, cfg.model || 'no model'),
        model && !model.available ? h('span', { class: 'warn-ico', title: 'Provider not configured' }, icon('alert', 13)) : null));
      const approvals = (cfg.tools || []).filter((t) => t.approval).length;
      body.append(h('div', { class: 'chips' },
        h('span', { class: 'chip', title: 'Granted tools' }, icon('tool', 12), (cfg.tools || []).length),
        approvals ? h('span', { class: 'chip lock', title: 'Tools needing approval' }, icon('lock', 12), approvals) : null,
        cfg.memory?.writeKey ? h('span', { class: 'chip mem', title: 'Writes to shared memory' }, icon('memory', 12), cfg.memory.writeKey) : null,
        cfg.memory?.reads ? h('span', { class: 'chip', title: 'Reads from shared memory' }, '↧', clip(cfg.memory.reads, 14)) : null,
      ));
      if (cfg.systemPrompt) body.append(h('div', { class: 'node-prompt' }, clip(cfg.systemPrompt, 90)));
    } else if (n.type === 'condition') {
      body.append(h('div', { class: 'cond-expr mono' }, cfg.mode === 'llm' ? `🧠 ${clip(cfg.question, 60)}` : clip(cfg.expression, 70)));
    } else if (n.type === 'input') {
      body.append(h('div', { class: 'node-prompt' }, cfg.defaultInput ? clip(cfg.defaultInput, 90) : 'Run input goes here'));
    } else if (n.type === 'output') {
      body.append(h('div', { class: 'node-prompt mono' }, clip(cfg.template || '{{inputs}}', 60)));
    }
    if (st && (st.status === 'done' || st.status === 'error')) {
      body.append(h('div', { class: 'run-line' },
        st.status === 'error' ? h('span', { class: 'err' }, clip(st.error, 60)) : [fmtMs(st.durationMs), fmtTok(st.usage), st.branch ? `→ ${st.branch}` : '', st.iterations > 1 ? `↻ pass ${st.iterations}` : ''].filter(Boolean).join(' · '),
        st.truncated ? h('span', { class: 'warn', title: 'The answer was cut off at this agent’s Max tokens' }, ' · ⚠ cut off') : null,
      ));
    } else if (st?.status === 'running' && st.iterations > 1) {
      body.append(h('div', { class: 'run-line' }, `↻ pass ${st.iterations}…`));
    } else if (st?.status === 'waiting') {
      body.append(h('div', { class: 'run-line wait' }, icon('lock', 12), ' waiting for approval'));
    }

    const kids = [head, body];
    if (n.type === 'condition') {
      kids.splice(1, 0, h('div', { class: 'cond-rows' },
        h('div', { class: `cond-row t ${st?.branch === 'true' ? 'taken' : ''}` }, h('span', null, '✓ true')),
        h('div', { class: `cond-row f ${st?.branch === 'false' ? 'taken' : ''}` }, h('span', null, '✗ false'))));
    }
    // ports
    if (n.type !== 'input') kids.push(h('div', { class: 'port in', dataset: { port: 'in' }, style: { top: `${HEAD_H / 2}px` } }));
    if (n.type === 'condition') {
      for (const p of ['true', 'false']) {
        const pos = portPos({ ...n, x: 0, y: 0 }, p);
        kids.push(h('div', { class: `port out ${p}`, dataset: { port: p }, style: { top: `${pos.y}px` }, onPointerdown: (e) => this.startConnect(e, n.id, p) }));
      }
    } else if (n.type !== 'output') {
      kids.push(h('div', { class: 'port out', dataset: { port: 'out' }, style: { top: `${HEAD_H / 2}px` }, onPointerdown: (e) => this.startConnect(e, n.id, 'out') }));
    }
    el.replaceChildren(...kids);
    this.applyNodeFlags(id);
  }

  applyNodeFlags(id) {
    const el = this.els.get(id);
    if (!el) return;
    const v = state.validation;
    el.classList.toggle('has-error', v.errors.some((e) => e.nodeId === id));
    el.classList.toggle('has-warn', !v.errors.some((e) => e.nodeId === id) && v.warnings.some((e) => e.nodeId === id));
  }

  applyValidation() { for (const id of this.els.keys()) this.applyNodeFlags(id); }

  applySelection() {
    const sel = state.selection;
    for (const [id, el] of this.els) el.classList.toggle('selected', sel?.type === 'node' && sel.id === id);
    this.renderEdges();
  }

  edgeRunClass(e) {
    const run = state.run;
    if (!run) return '';
    const src = run.nodeStates[e.from];
    const dst = run.nodeStates[e.to];
    if (e.loop) return (run.loops?.[e.id] || 0) > 0 ? (run.live && dst?.status === 'running' ? 'taken flow' : 'taken') : '';
    if (!src) return '';
    if (src.status === 'skipped') return 'skipped';
    if (src.status === 'done') {
      const node = S.findNode(e.from);
      if (node?.type === 'condition' && (e.fromPort || 'true') !== src.branch) return 'skipped';
      return run.live && dst && (dst.status === 'running' || dst.status === 'waiting') ? 'taken flow' : 'taken';
    }
    return '';
  }

  renderEdges() {
    const wf = state.wf;
    if (!wf) return;
    this.edgeGroup.replaceChildren();
    for (const e of wf.edges) {
      const a = S.findNode(e.from), b = S.findNode(e.to);
      if (!a || !b) continue;
      const pa = portPos(a, e.fromPort || 'out'), pb = portPos(b, 'in');
      const geo = e.loop ? loopGeometry(pa, pb) : null;
      const d = geo ? geo.d : edgePath(pa, pb);
      const sel = state.selection?.type === 'edge' && state.selection.id === e.id;
      const g = svg('g', { class: `edge ${a.type === 'condition' ? `branch-${e.fromPort}` : ''} ${e.loop ? 'loop' : ''} ${sel ? 'selected' : ''} ${this.edgeRunClass(e)}`, 'data-id': e.id },
        svg('path', { class: 'hit', d }),
        svg('path', { class: 'line', d, 'marker-end': 'url(#arrow)' }));
      if (e.loop) {
        const n = state.run?.loops?.[e.id] || 0;
        g.append(svg('text', { class: 'edge-label loop-label', x: geo.mid.x, y: geo.mid.y + 16, 'text-anchor': 'middle' },
          `↻ ${e.fromPort} · ${n ? `${n}/` : 'max '}${e.maxIterations ?? 3}×`));
      } else if (a.type === 'condition') {
        g.append(svg('text', { class: 'edge-label', x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 - 6, 'text-anchor': 'middle' }, e.fromPort));
      }
      g.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); S.select({ type: 'edge', id: e.id }); });
      this.edgeGroup.append(g);
    }
  }

  // ------------------------------------------------------------ run state
  applyRun() {
    for (const id of this.els.keys()) this.refreshNode(id);
    this.renderEdges();
  }
  onRunEvent(ev) {
    if (ev.nodeId && ['node.start', 'node.end', 'node.skip', 'node.error', 'approval.requested', 'approval.resolved'].includes(ev.type)) {
      this.refreshNode(ev.nodeId);
      this.renderEdges();
    } else if (ev.type === 'run.end' || ev.type === 'loop.iteration' || ev.type === 'loop.exhausted') this.applyRun();
  }

  // ------------------------------------------------------------ view
  applyView() {
    const { x, y, k } = this.view;
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
    this.root.style.setProperty('--grid', `${24 * k}px`);
    this.root.style.backgroundPosition = `${x}px ${y}px`;
    this.zoomLabel.textContent = `${Math.round(k * 100)}%`;
  }

  fit() {
    const nodes = state.wf?.nodes || [];
    const r = this.root.getBoundingClientRect();
    if (!nodes.length || !r.width) { this.view = { x: 60, y: 60, k: 1 }; return this.applyView(); }
    const minX = Math.min(...nodes.map((n) => n.x)), maxX = Math.max(...nodes.map((n) => n.x + NODE_W));
    const minY = Math.min(...nodes.map((n) => n.y)), maxY = Math.max(...nodes.map((n) => n.y + 130));
    const pad = 36;
    const k = Math.min(1.1, Math.max(0.3, Math.min((r.width - pad * 2) / (maxX - minX), (r.height - pad * 2) / (maxY - minY))));
    this.view = { k, x: (r.width - (maxX - minX) * k) / 2 - minX * k, y: (r.height - (maxY - minY) * k) / 2 - minY * k };
    this.applyView();
  }

  zoomAt(factor, cx, cy) {
    const { x, y, k } = this.view;
    const nk = Math.min(2, Math.max(0.25, k * factor));
    this.view = { k: nk, x: cx - (cx - x) * (nk / k), y: cy - (cy - y) * (nk / k) };
    this.applyView();
  }

  toWorld(clientX, clientY) {
    const r = this.root.getBoundingClientRect();
    return { x: (clientX - r.left - this.view.x) / this.view.k, y: (clientY - r.top - this.view.y) / this.view.k };
  }

  centerWorld() {
    const r = this.root.getBoundingClientRect();
    return this.toWorld(r.left + r.width / 2, r.top + r.height / 2);
  }

  buildControls() {
    this.zoomLabel = h('span', { class: 'zoom-label' }, '100%');
    const btn = (ic, title, fn) => h('button', { class: 'icon-btn', title, onClick: fn }, icon(ic, 16));
    const center = () => { const r = this.root.getBoundingClientRect(); return [r.width / 2, r.height / 2]; };
    return h('div', { class: 'canvas-controls' },
      btn('zoomout', 'Zoom out', () => this.zoomAt(1 / 1.2, ...center())),
      this.zoomLabel,
      btn('zoomin', 'Zoom in', () => this.zoomAt(1.2, ...center())),
      btn('fit', 'Fit to view', () => this.fit()),
    );
  }

  // ------------------------------------------------------------ interaction
  bindEvents() {
    const root = this.root;
    root.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = root.getBoundingClientRect();
        this.zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      } else {
        this.view.x -= e.deltaX; this.view.y -= e.deltaY; this.applyView();
      }
    }, { passive: false });

    root.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.node, .canvas-controls, .edge')) return;
      if (e.button !== 0 && e.button !== 1) return;
      const start = { x: e.clientX, y: e.clientY, vx: this.view.x, vy: this.view.y };
      let moved = false;
      root.setPointerCapture(e.pointerId);
      root.classList.add('panning');
      const move = (ev) => {
        const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        this.view.x = start.vx + dx; this.view.y = start.vy + dy; this.applyView();
      };
      const up = () => {
        root.classList.remove('panning');
        root.removeEventListener('pointermove', move);
        root.removeEventListener('pointerup', up);
        if (!moved) S.select(null);
      };
      root.addEventListener('pointermove', move);
      root.addEventListener('pointerup', up);
    });

    root.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('application/x-pravah-node')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    root.addEventListener('drop', (e) => {
      const raw = e.dataTransfer.getData('application/x-pravah-node');
      if (!raw) return;
      e.preventDefault();
      const { type, preset } = JSON.parse(raw);
      const p = this.toWorld(e.clientX, e.clientY);
      S.addNode(type, Math.round((p.x - NODE_W / 2) / SNAP) * SNAP, Math.round((p.y - 23) / SNAP) * SNAP, preset);
    });
  }

  onNodePointerDown(e, id) {
    if (e.button !== 0 || e.target.closest('.port')) return;
    e.stopPropagation();
    S.select({ type: 'node', id });
    const el = this.els.get(id);
    const n = S.findNode(id);
    const start = { x: e.clientX, y: e.clientY, nx: n.x, ny: n.y };
    let moved = false;
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    const move = (ev) => {
      const dx = (ev.clientX - start.x) / this.view.k, dy = (ev.clientY - start.y) / this.view.k;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      moved = true;
      S.moveNode(id, Math.round((start.nx + dx) / SNAP) * SNAP, Math.round((start.ny + dy) / SNAP) * SNAP);
    };
    const up = () => {
      el.classList.remove('dragging');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (moved) S.commitMove();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  startConnect(e, fromId, port) {
    e.stopPropagation();
    e.preventDefault();
    const root = this.root;
    const a = S.findNode(fromId);
    const from = portPos(a, port);
    root.setPointerCapture(e.pointerId);
    root.classList.add('connecting');
    let hover = null;
    const move = (ev) => {
      const p = this.toWorld(ev.clientX, ev.clientY);
      this.tempPath.setAttribute('d', edgePath(from, p));
      const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.node');
      const tid = target?.dataset.id;
      if (hover && hover !== target) hover.classList.remove('drop-ok', 'drop-bad');
      hover = target || null;
      if (target) {
        const tn = S.findNode(tid);
        const ok = tid !== fromId && tn.type !== 'input';
        target.classList.toggle('drop-ok', ok);
        target.classList.toggle('drop-bad', !ok);
      }
    };
    const up = (ev) => {
      root.releasePointerCapture?.(e.pointerId);
      root.classList.remove('connecting');
      root.removeEventListener('pointermove', move);
      root.removeEventListener('pointerup', up);
      this.tempPath.setAttribute('d', '');
      hover?.classList.remove('drop-ok', 'drop-bad');
      const tid = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.node')?.dataset.id;
      if (tid) {
        const r = S.addEdge(fromId, port, tid);
        if (!r.ok) toast(r.reason, 'error');
        else if (r.loop) toast(`Loop created — repeats up to ${r.edge.maxIterations}×. Change the limit in the inspector.`);
      }
    };
    root.addEventListener('pointermove', move);
    root.addEventListener('pointerup', up);
  }
}
