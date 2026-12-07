// Shared helpers for the account and knowledge pages: API calls, the top bar, toasts and formatting.
import { h, fill } from './util.js';

export { h, fill };

export async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) {
    location.href = `/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('Signed out');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status });
  return data;
}

let host;
export function toast(msg, kind = 'info', ms = 4000) {
  if (!host) { host = h('div', { class: 'toast-host', role: 'status', 'aria-live': 'polite' }); document.body.append(host); }
  const el = h('div', { class: `toast ${kind}` }, msg);
  host.append(el);
  setTimeout(() => el.remove(), ms);
}

export const fmtCredits = (n) => Number(n ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
export const fmtInr = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
export const fmtDate = (d) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
export const fmtDay = (d) => (d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');

function avatar(user) {
  const el = h('span', { class: 'avatar' });
  if (user.picture) el.append(h('img', { src: user.picture, alt: '', referrerpolicy: 'no-referrer' }));
  else el.textContent = (user.name || user.email || '?').trim()[0].toUpperCase();
  return el;
}

export async function signOut(everywhere = false) {
  await fetch(everywhere ? '/api/auth/logout-all' : '/auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/';
}

/** Render the top bar into #top and return { user, balance }. */
export async function shell(active) {
  const me = await api('GET', '/api/me');
  const menu = h('div', { class: 'menu' },
    h('button', { class: 'avatar-btn', 'aria-haspopup': 'menu', 'aria-label': 'Account menu', onClick: (e) => { e.stopPropagation(); menu.classList.toggle('open'); } }, avatar(me.user)),
    h('div', { class: 'menu-pop', role: 'menu' },
      h('div', { class: 'who' }, h('b', {}, me.user.name || me.user.email), h('span', { class: 'muted' }, me.user.email)),
      h('a', { href: '/app' }, 'Workflows'),
      h('a', { href: '/knowledge' }, 'Knowledge'),
      h('a', { href: '/account' }, 'Account and billing'),
      h('button', { onClick: () => signOut() }, 'Sign out')));
  document.addEventListener('click', () => menu.classList.remove('open'));
  const link = (href, label) => h('a', { href, class: active === href ? 'on' : null }, label);
  fill(document.getElementById('top'), h('div', { class: 'wrap' },
    h('a', { class: 'brand', href: '/' }, h('span', { class: 'logo', 'aria-hidden': 'true' }), 'Pravah'),
    h('nav', {}, link('/app', 'Workflows'), link('/knowledge', 'Knowledge'), link('/account', 'Account')),
    h('span', { class: 'spacer' }),
    h('a', { class: 'chip', href: '/account#buy', title: 'Credit balance' }, h('b', { id: 'balance-chip' }, fmtCredits(me.balance)), ' credits'),
    menu));
  return me;
}

export function setBalance(n) {
  const el = document.getElementById('balance-chip');
  if (el) el.textContent = fmtCredits(n);
}
