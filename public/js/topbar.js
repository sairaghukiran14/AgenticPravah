// Top bar: brand, workflow switcher, undo/redo, validation + save state, run controls.
import { h, svg, icon, toast, clear } from './util.js';
import * as S from './store.js';
import * as R from './run.js';
import * as api from './api.js';

const { state } = S;

const Logo = () =>
  svg('svg', { viewBox: '0 0 32 32', width: 26, height: 26, class: 'logo' },
    svg('defs', null, svg('linearGradient', { id: 'lg', x1: 0, y1: 0, x2: 1, y2: 1 }, svg('stop', { offset: '0', 'stop-color': '#2dd4bf' }), svg('stop', { offset: '1', 'stop-color': '#818cf8' }))),
    svg('rect', { x: 1, y: 1, width: 30, height: 30, rx: 8, fill: 'url(#lg)' }),
    svg('path', { d: 'M7 21c4 0 4-10 9-10s5 10 9 10', fill: 'none', stroke: '#0b1020', 'stroke-width': 2.6, 'stroke-linecap': 'round' }),
    svg('circle', { cx: 7, cy: 21, r: 2, fill: '#0b1020' }), svg('circle', { cx: 25, cy: 21, r: 2, fill: '#0b1020' }));

function download(filename, text) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: filename });
  document.body.append(a); a.click(); a.remove();
}

export function mountTopbar(root) {
  const select = h('select', { class: 'wf-select', 'aria-label': 'Workflow', onChange: (e) => S.openWorkflow(e.target.value).catch((err) => toast(err.message, 'error')) });
  const nameInput = h('input', { class: 'wf-name', type: 'text', 'aria-label': 'Workflow name', spellcheck: 'false', onInput: (e) => S.updateWorkflow((w) => { w.name = e.target.value || 'Untitled workflow'; }, 'wfname') });
  const undoBtn = h('button', { class: 'icon-btn', title: 'Undo (⌘Z)', onClick: S.undo }, icon('undo'));
  const redoBtn = h('button', { class: 'icon-btn', title: 'Redo (⇧⌘Z)', onClick: S.redo }, icon('redo'));
  const issueChip = h('button', { class: 'chip-issue', onClick: () => { const i = [...state.validation.errors, ...state.validation.warnings].find((x) => x.nodeId); if (i) S.select({ type: 'node', id: i.nodeId }); else S.select(null); } });
  const saveEl = h('span', { class: 'save-state' });
  const providerEl = h('span', { class: 'provider-pill' });
  const runLabel = h('span', null, 'Run');
  const runBtn = h('button', { class: 'btn primary run-btn', onClick: () => togglePopover() }, icon('play', 14), runLabel, h('kbd', null, '⌘↵'));
  const stopBtn = h('button', { class: 'btn danger', style: { display: 'none' }, onClick: R.cancel }, icon('stop', 13), 'Stop');
  const menuBtn = h('button', { class: 'icon-btn', title: 'Workflow menu', onClick: (e) => { e.stopPropagation(); toggleMenu(); } }, icon('settings'));
  const fileInput = h('input', { type: 'file', accept: 'application/json,.json', style: { display: 'none' }, onChange: async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try { await S.importWorkflow(JSON.parse(await f.text())); toast('Workflow imported'); } catch (err) { toast(`Import failed: ${err.message}`, 'error'); }
  } });

  // ---- menu
  let menu = null;
  const closeMenu = () => { menu?.remove(); menu = null; };
  const toggleMenu = () => {
    if (menu) return closeMenu();
    const item = (ic, label, fn, cls = '') => h('button', { class: `menu-item ${cls}`, onClick: () => { closeMenu(); fn(); } }, icon(ic, 14), label);
    menu = h('div', { class: 'popover menu' },
      item('plus', 'New workflow', () => S.newWorkflow().catch((e) => toast(e.message, 'error'))),
      item('dup', 'Duplicate', () => S.duplicateWorkflow().catch((e) => toast(e.message, 'error'))),
      item('download', 'Export JSON', () => download(`${(state.wf.name || 'workflow').replace(/[^\w-]+/g, '_')}.json`, JSON.stringify(state.wf, null, 2))),
      item('upload', 'Import JSON…', () => fileInput.click()),
      h('hr'),
      item('trash', 'Delete workflow', () => { if (confirm(`Delete “${state.wf.name}”? This cannot be undone.`)) S.removeWorkflow().catch((e) => toast(e.message, 'error')); }, 'danger'));
    root.append(menu);
  };

  // ---- run popover
  let pop = null;
  const closePopover = () => { pop?.remove(); pop = null; };
  const inputKey = () => `pravah.input.${state.wf?.id}`;
  const togglePopover = () => {
    if (state.run?.live) return;
    if (pop) return closePopover();
    const inNode = state.wf.nodes.find((n) => n.type === 'input');
    let saved = null;
    try { saved = localStorage.getItem(inputKey()); } catch { /* ignore */ }
    const ta = h('textarea', { rows: 5, spellcheck: 'false', placeholder: 'What should the workflow work on?' });
    ta.value = saved ?? inNode?.config?.defaultInput ?? '';
    const go = () => {
      const v = ta.value;
      try { localStorage.setItem(inputKey(), v); } catch { /* ignore */ }
      closePopover();
      S.emit('open-tab', 'trace');
      R.startRun(v);
    };
    ta.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); go(); } if (e.key === 'Escape') closePopover(); });
    const errs = state.validation.errors.length;
    pop = h('div', { class: 'popover run-pop' },
      h('div', { class: 'pop-title' }, 'Run input'),
      ta,
      errs ? h('div', { class: 'banner bad' }, icon('alert', 14), `${errs} validation error${errs > 1 ? 's' : ''} — the run will be rejected until fixed.`) : null,
      h('div', { class: 'pop-actions' }, h('span', { class: 'hint' }, 'Leave empty to use the Input node default'), h('button', { class: 'btn primary', onClick: go }, icon('play', 13), 'Start run', h('kbd', null, '⌘↵'))));
    root.append(pop);
    ta.focus();
  };
  document.addEventListener('pointerdown', (e) => {
    if (pop && !pop.contains(e.target) && !runBtn.contains(e.target)) closePopover();
    if (menu && !menu.contains(e.target)) closeMenu();
  });

  // ---- account: credits chip + user menu
  const creditsEl = h('b', null, '–');
  const creditsChip = h('a', { class: 'credits-chip', href: '/account#buy', title: 'Credit balance. Click to buy more.' }, creditsEl, ' credits');
  const avatar = h('span', { class: 'avatar' }, '?');
  let userMenu = null;
  let me = null;
  const closeUserMenu = () => { userMenu?.remove(); userMenu = null; };
  const link = (ic, label, href) => h('a', { class: 'menu-item', href }, icon(ic, 14), label);
  const userBtn = h('button', { class: 'icon-btn user-btn', title: 'Account', onClick: (e) => {
    e.stopPropagation();
    if (userMenu) return closeUserMenu();
    userMenu = h('div', { class: 'popover menu user-menu' },
      me ? h('div', { class: 'menu-who' }, h('b', null, me.user.name || me.user.email), h('span', null, me.user.email)) : null,
      link('doc', 'Knowledge', '/knowledge'),
      link('settings', 'Account, billing and activity', '/account'),
      link('doc', 'How it works', '/how-it-works.html'),
      h('hr'),
      h('button', { class: 'menu-item', onClick: async () => { await api.logout().catch(() => {}); location.href = '/'; } }, icon('stop', 14), 'Sign out'));
    root.append(userMenu);
  } }, avatar);
  const refreshMe = async () => {
    try {
      me = await api.me();
      creditsEl.textContent = Number(me.balance).toLocaleString('en-IN', { maximumFractionDigits: 2 });
      creditsChip.classList.toggle('low', me.balance < 5);
      if (me.user.picture) avatar.replaceChildren(h('img', { src: me.user.picture, alt: '', referrerpolicy: 'no-referrer' }));
      else avatar.textContent = (me.user.name || me.user.email || '?').trim()[0].toUpperCase();
    } catch { /* api.js redirects on 401 */ }
  };
  document.addEventListener('pointerdown', (e) => { if (userMenu && !userMenu.contains(e.target) && !userBtn.contains(e.target)) closeUserMenu(); });
  S.on('run:event', (ev) => { if (ev.type === 'run.end' || ev.type === 'credits.exhausted') refreshMe(); });

  // ---- reactive bits
  const renderList = () => {
    select.replaceChildren(...state.workflows.map((w) => h('option', { value: w.id, selected: w.id === state.wf?.id }, w.name)));
    if (state.wf) select.value = state.wf.id;
  };
  const renderValidation = () => {
    const { errors, warnings } = state.validation;
    issueChip.className = `chip-issue ${errors.length ? 'bad' : warnings.length ? 'warn' : 'ok'}`;
    issueChip.replaceChildren(icon(errors.length || warnings.length ? 'alert' : 'check', 13), errors.length ? `${errors.length} error${errors.length > 1 ? 's' : ''}` : warnings.length ? `${warnings.length} warning${warnings.length > 1 ? 's' : ''}` : 'Valid');
    issueChip.title = [...errors, ...warnings].map((i) => `• ${i.message}`).join('\n') || 'No issues';
  };
  const renderSave = () => {
    const m = { saved: ['ok', 'Saved'], saving: ['', 'Saving…'], dirty: ['', 'Unsaved…'], error: ['bad', 'Save failed'] }[state.saveState];
    saveEl.className = `save-state ${m[0]}`; saveEl.textContent = m[1];
  };
  const renderHistory = () => { undoBtn.disabled = !S.canUndo(); redoBtn.disabled = !S.canRedo(); };
  const renderRun = () => {
    const live = !!state.run?.live;
    runBtn.disabled = live; stopBtn.style.display = live ? '' : 'none';
    runBtn.firstChild.replaceWith(live ? h('span', { class: 'spinner light' }) : icon('play', 14));
    runLabel.textContent = live ? 'Running' : 'Run';
  };
  const renderProvider = () => {
    const ps = state.meta?.providers || [];
    const a = ps.find((p) => p.id === 'anthropic');
    providerEl.className = `provider-pill ${a?.available ? 'ok' : 'warn'}`;
    providerEl.replaceChildren(h('span', { class: 'dot' }), a?.available ? 'Claude connected' : 'Simulator mode');
    providerEl.title = a?.available ? 'ANTHROPIC_API_KEY detected on the server' : 'No ANTHROPIC_API_KEY on the server. Agents using claude-* models will fail; the Simulator model works offline.\nStart the server with: ANTHROPIC_API_KEY=sk-ant-… npm start';
  };
  const renderName = () => { if (state.wf && document.activeElement !== nameInput) nameInput.value = state.wf.name; };

  S.on('workflows', renderList);
  S.on('wf:loaded', () => { renderList(); renderName(); renderValidation(); renderRun(); closePopover(); });
  S.on('validation', renderValidation);
  S.on('save', renderSave);
  S.on('history', renderHistory);
  S.on('meta', renderProvider);
  S.on('run:reset', renderRun);
  S.on('run:end', renderRun);
  S.on('run:event', (ev) => { if (ev.type === 'run.end') renderRun(); });

  root.append(
    h('div', { class: 'brand' }, Logo(), h('div', null, h('b', null, 'Pravah'), h('span', null, 'Agentic OS'))),
    h('div', { class: 'wf-switch' }, select, nameInput, menuBtn, fileInput),
    h('div', { class: 'hist' }, undoBtn, redoBtn),
    h('div', { class: 'spacer' }),
    providerEl, issueChip, saveEl, stopBtn, runBtn, creditsChip, userBtn,
  );
  renderList(); renderValidation(); renderSave(); renderHistory(); renderProvider(); renderRun(); refreshMe();

  return { openRun: togglePopover, closePopover, isPopoverOpen: () => !!pop };
}
