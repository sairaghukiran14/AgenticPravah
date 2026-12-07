import * as S from './store.js';
import * as R from './run.js';
import { Canvas } from './canvas.js';
import { mountInspector } from './inspector.js';
import { mountPanels, mountApprovals } from './panels.js';
import { mountTopbar } from './topbar.js';
import { mountPalette } from './palette.js';
import { h, $, toast } from './util.js';

async function boot() {
  const canvas = new Canvas($('#canvas'));
  const topbar = mountTopbar($('#topbar'));
  mountPalette($('#palette'), { getCenter: () => canvas.centerWorld() });
  mountInspector($('#inspector'));
  mountPanels($('#panel'), { onToggle: (collapsed) => document.documentElement.style.setProperty('--panel-h', collapsed ? '40px' : (localStorage.getItem('pravah.panelH') || '300px')) });
  mountApprovals($('#approvals'));
  mountResizer();

  try {
    await S.init();
  } catch (e) {
    document.body.append(h('div', { class: 'fatal' }, h('h2', null, 'Could not reach the Pravah server'), h('p', null, e.message), h('p', null, 'Start it with ', h('code', null, 'npm start'), ' and reload.')));
    return;
  }
  window.pravah = { S, R, canvas }; // handy for debugging in the console
  bindKeys(canvas, topbar);
}

function mountResizer() {
  const handle = $('#resizer');
  const saved = localStorage.getItem('pravah.panelH');
  if (saved) document.documentElement.style.setProperty('--panel-h', saved);
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const h = Math.min(window.innerHeight - 220, Math.max(120, window.innerHeight - ev.clientY));
      document.documentElement.style.setProperty('--panel-h', `${h}px`);
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      try { localStorage.setItem('pravah.panelH', getComputedStyle(document.documentElement).getPropertyValue('--panel-h').trim()); } catch { /* ignore */ }
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}

function bindKeys(canvas, topbar) {
  window.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    const t = e.target;
    const typing = t.matches?.('input, textarea, select, [contenteditable]');
    if (mod && e.key === 'Enter') { e.preventDefault(); if (!topbar.isPopoverOpen()) topbar.openRun(); return; }
    if (e.key === 'Escape') { topbar.closePopover(); if (!typing) S.select(null); return; }
    if (typing) return;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? S.redo() : S.undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); S.redo(); return; }
    const sel = S.state.selection;
    if (mod && e.key.toLowerCase() === 'd' && sel?.type === 'node') { e.preventDefault(); S.duplicateNode(sel.id); return; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && sel) {
      e.preventDefault();
      if (sel.type === 'node') S.removeNode(sel.id); else S.removeEdge(sel.id);
      return;
    }
    if (e.key === '0' && mod) { e.preventDefault(); canvas.fit(); }
  });
  window.addEventListener('beforeunload', () => S.flushSave());
  window.addEventListener('error', (e) => toast(`Unexpected error: ${e.message}`, 'error'));
}

boot();
