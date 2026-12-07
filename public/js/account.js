// Account page: balance and credit packs (Razorpay Checkout), usage, ledger, payments, activity log, admin.
import { api, h, fill, toast, shell, setBalance, signOut, fmtCredits, fmtInr, fmtDate, fmtDay } from './site.js';

const $ = (id) => document.getElementById(id);
const me = await shell('/account');
const isAdmin = me.user.role === 'admin';
$('who').textContent = `${me.user.name ? `${me.user.name} · ` : ''}${me.user.email}${isAdmin ? ' · admin' : ''}`;
$('logout').onclick = () => signOut();
$('logout-all').onclick = () => { if (confirm('Sign out of every device, including this one?')) signOut(true); };

// ------------------------------------------------------------ billing
let billing;
async function loadBilling() {
  billing = await api('GET', '/api/billing');
  $('balance').textContent = fmtCredits(billing.balance);
  setBalance(billing.balance);
  renderPacks();
  renderUsage(billing.usage);
  renderLedger(billing.ledger);
  renderPayments(billing.payments);
}

function renderPacks() {
  fill($('packs'), billing.packs.map((p) => h('div', { class: `pack${p.popular ? ' popular' : ''}` },
    h('span', { class: 'fine' }, p.name, p.popular ? ' · most popular' : ''),
    h('b', {}, fmtInr(p.amount)),
    h('span', { class: 'muted' }, `${p.credits.toLocaleString('en-IN')} credits · ${p.blurb}`),
    h('button', { class: `btn ${p.popular ? 'primary' : 'ghost'} small`, disabled: !billing.paymentsEnabled, onClick: () => buy(p) }, `Buy ${p.name}`))));
  $('pay-note').textContent = billing.paymentsEnabled
    ? 'Payments are processed by Razorpay (UPI, cards, netbanking, wallets). Credits are added as soon as the payment is confirmed and never expire.'
    : 'Payments are not configured on this server yet (set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET).';
}

let checkoutJs;
function loadCheckout() {
  checkoutJs ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = resolve;
    s.onerror = () => { checkoutJs = null; reject(new Error('Could not load Razorpay Checkout. Check your connection and try again.')); };
    document.head.append(s);
  });
  return checkoutJs;
}

async function buy(pack) {
  try {
    const [order] = await Promise.all([api('POST', '/api/billing/orders', { packId: pack.id }), loadCheckout()]);
    const rzp = new window.Razorpay({
      key: order.keyId, order_id: order.orderId, amount: order.amount, currency: order.currency,
      name: 'Pravah', description: `${pack.name}: ${pack.credits.toLocaleString('en-IN')} credits`,
      prefill: { name: me.user.name || '', email: me.user.email },
      theme: { color: '#7c8cff' },
      handler: async (resp) => {
        try {
          const r = await api('POST', '/api/billing/confirm', { orderId: resp.razorpay_order_id, paymentId: resp.razorpay_payment_id, signature: resp.razorpay_signature });
          toast(`Payment received: ${fmtCredits(r.credited)} credits added.`, 'ok');
        } catch (e) {
          toast(`${e.message}. If you were charged, the credits will arrive once Razorpay confirms the payment.`, 'bad', 9000);
        }
        loadBilling(); loadAudit(true);
      },
    });
    rzp.on('payment.failed', (r) => toast(`Payment failed: ${r.error?.description || 'unknown error'}`, 'bad', 7000));
    rzp.open();
  } catch (e) {
    toast(e.message, 'bad', 7000);
  }
}

function renderUsage(rows) {
  const days = [];
  const today = new Date(); today.setHours(0, 0, 0, 0);
  for (let i = 29; i >= 0; i--) { const d = new Date(today); d.setDate(d.getDate() - i); days.push({ key: d.toDateString(), date: d, credits: 0, calls: 0 }); }
  const byDay = new Map(days.map((d) => [d.key, d]));
  const byModel = new Map();
  for (const r of rows) {
    const d = byDay.get(new Date(r.day).toDateString());
    if (d) { d.credits += r.credits; d.calls += r.calls; }
    const m = byModel.get(r.model || 'other') || { calls: 0, credits: 0 };
    m.calls += r.calls; m.credits += r.credits;
    byModel.set(r.model || 'other', m);
  }
  const max = Math.max(...days.map((d) => d.credits));
  const total = days.reduce((s, d) => s + d.credits, 0);
  $('usage-total').textContent = `${fmtCredits(total)} credits in total`;
  const chart = $('usage-chart');
  if (!total) {
    fill(chart, h('div', { class: 'empty', style: { width: '100%', alignSelf: 'center' } }, 'No usage yet. Run a workflow and it will show up here.'));
  } else {
    fill(chart,
      h('span', { class: 'max' }, `${fmtCredits(max)} credits`),
      days.map((d) => h('div', { class: `bar${d.credits ? '' : ' zero'}`, tabindex: d.credits ? '0' : null, 'aria-label': `${fmtDay(d.date)}: ${fmtCredits(d.credits)} credits, ${d.calls} calls` },
        h('i', { style: { height: `${d.credits ? Math.max(2, (d.credits / max) * 100) : 0}%` } }),
        h('span', { class: 'tip' }, h('b', {}, fmtDay(d.date)), ` · ${fmtCredits(d.credits)} credits · ${d.calls} call${d.calls === 1 ? '' : 's'}`))));
  }
  chart.nextElementSibling?.classList.contains('usage-axis') && chart.nextElementSibling.remove();
  chart.after(h('div', { class: 'usage-axis' }, h('span', {}, fmtDay(days[0].date)), h('span', {}, fmtDay(days[14].date)), h('span', {}, 'Today')));
  const models = [...byModel].sort((a, b) => b[1].credits - a[1].credits);
  fill($('usage-models').tBodies[0], models.length
    ? models.map(([m, v]) => h('tr', {}, h('td', {}, m), h('td', { class: 'num' }, v.calls), h('td', { class: 'num' }, fmtCredits(v.credits))))
    : h('tr', {}, h('td', { colspan: 3, class: 'empty' }, 'Nothing yet')));
}

const LEDGER_KIND = { grant: 'Free credits', purchase: 'Purchase', usage: 'Model usage', refund: 'Refund', adjust: 'Adjustment' };
function renderLedger(rows) {
  fill($('ledger').tBodies[0], rows.length ? rows.map((e) => h('tr', {},
    h('td', {}, fmtDate(e.createdAt)),
    h('td', {}, LEDGER_KIND[e.kind] || e.kind, e.kind === 'usage' && e.meta?.model ? h('div', { class: 'fine' }, e.meta.model) : null),
    h('td', { class: `num ${e.credits > 0 ? 'pos' : 'neg'}` }, `${e.credits > 0 ? '+' : ''}${fmtCredits(e.credits)}`),
    h('td', { class: 'num' }, fmtCredits(e.balance)))) : h('tr', {}, h('td', { colspan: 4, class: 'empty' }, 'No credit activity yet')));
}

function renderPayments(rows) {
  const badge = (s) => h('span', { class: `badge ${s === 'paid' ? 'ok' : s === 'failed' ? 'bad' : ''}` }, s);
  fill($('payments').tBodies[0], rows.length ? rows.map((p) => h('tr', {},
    h('td', {}, fmtDate(p.paidAt || p.createdAt)),
    h('td', {}, p.packId, h('div', { class: 'fine' }, `${p.credits.toLocaleString('en-IN')} credits`)),
    h('td', { class: 'num' }, fmtInr(p.amount)),
    h('td', {}, badge(p.status)))) : h('tr', {}, h('td', { colspan: 4, class: 'empty' }, 'No payments yet')));
}

// ------------------------------------------------------------ activity log
const ACTION = {
  'auth.login': 'Signed in', 'auth.logout': 'Signed out', 'auth.logout_all': 'Signed out everywhere',
  'credits.grant': 'Free credits granted', 'credits.purchase': 'Credits purchased', 'credits.adjust': 'Credits adjusted by an admin',
  'payment.order': 'Payment started', 'payment.failed': 'Payment failed',
  'run.start': 'Run started', 'run.end': 'Run finished', 'run.cancel': 'Run cancelled', 'approval.decide': 'Approval decided',
  'workflow.create': 'Workflow created', 'workflow.update': 'Workflow edited', 'workflow.delete': 'Workflow deleted', 'workflow.memory_clear': 'Workflow memory cleared',
  'collection.create': 'Collection created', 'collection.delete': 'Collection deleted', 'document.upload': 'Document added', 'document.delete': 'Document deleted',
  'admin.disable_user': 'Account disabled by an admin', 'admin.enable_user': 'Account enabled by an admin',
};
const showMeta = (m) => Object.entries(m || {}).filter(([, v]) => v !== '' && v != null).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');
let oldest = null;
async function loadAudit(reset = false) {
  if (reset) oldest = null;
  const q = new URLSearchParams({ limit: '50' });
  if ($('audit-filter').value) q.set('action', $('audit-filter').value);
  if (oldest) q.set('before', oldest);
  if ($('audit-all').checked) q.set('all', '1');
  const rows = await api('GET', `/api/audit?${q}`);
  const body = $('audit').tBodies[0];
  if (reset) body.replaceChildren();
  for (const e of rows) {
    body.append(h('tr', {},
      h('td', {}, fmtDate(e.ts)),
      h('td', {}, ACTION[e.action] || e.action, h('div', { class: 'fine' }, e.action, e.actor !== 'user' ? ` · by ${e.actor}` : '')),
      h('td', { class: 'meta' }, [e.targetId && `${e.targetType || 'target'}: ${e.targetId}`, showMeta(e.meta), $('audit-all').checked && e.userId && `user: ${e.userId}`].filter(Boolean).join(' · ')),
      h('td', { class: 'fine' }, e.ip || '')));
  }
  if (reset && !rows.length) body.append(h('tr', {}, h('td', { colspan: 4, class: 'empty' }, 'Nothing here yet')));
  if (rows.length) oldest = rows[rows.length - 1].id;
  $('audit-more').hidden = rows.length < 50;
}
$('audit-filter').onchange = () => loadAudit(true);
$('audit-all').onchange = () => loadAudit(true);
$('audit-more').onclick = () => loadAudit();

// ------------------------------------------------------------ admin
async function loadUsers() {
  const users = await api('GET', '/api/admin/users');
  fill($('users').tBodies[0], users.map((u) => h('tr', {},
    h('td', {}, u.name || u.email, h('div', { class: 'fine' }, u.email), u.disabled ? h('span', { class: 'badge bad' }, 'disabled') : null),
    h('td', {}, u.role),
    h('td', { class: 'num' }, fmtCredits(Math.floor(u.balanceMc / 10) / 100)),
    h('td', {}, fmtDate(u.lastLoginAt)),
    h('td', { class: 'num' }, h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
      h('button', { class: 'btn ghost small', onClick: () => adjust(u) }, 'Credits…'),
      u.id !== me.user.id ? h('button', { class: `btn ${u.disabled ? 'ghost' : 'danger'} small`, onClick: () => toggle(u) }, u.disabled ? 'Enable' : 'Disable') : null)))));
}
async function adjust(u) {
  const v = prompt(`Add credits to ${u.email} (use a negative number to remove):`, '100');
  if (v == null) return;
  const reason = prompt('Reason (recorded in the audit log):', '') ?? '';
  try {
    await api('POST', `/api/admin/users/${u.id}/credits`, { credits: Number(v), reason });
    toast('Credits updated', 'ok');
    loadUsers(); loadAudit(true); if (u.id === me.user.id) loadBilling();
  } catch (e) { toast(e.message, 'bad'); }
}
async function toggle(u) {
  if (!u.disabled && !confirm(`Disable ${u.email}? They are signed out everywhere and can't sign in until re-enabled.`)) return;
  try {
    await api('POST', `/api/admin/users/${u.id}/disable`, { disabled: !u.disabled });
    loadUsers(); loadAudit(true);
  } catch (e) { toast(e.message, 'bad'); }
}
$('verify').onclick = async () => {
  $('verify-out').textContent = 'Checking…';
  try {
    const r = await api('GET', '/api/admin/audit/verify');
    $('verify-out').textContent = r.ok ? `Chain intact: ${r.count} entries verified` : `Chain broken at entry ${r.brokenAt}`;
    $('verify-out').className = r.ok ? 'pos fine' : 'fine';
    if (!r.ok) $('verify-out').style.color = 'var(--bad)';
  } catch (e) { $('verify-out').textContent = e.message; }
};

if (isAdmin) { $('admin').hidden = false; $('all-wrap').hidden = false; loadUsers(); }
await Promise.all([loadBilling(), loadAudit(true)]);

const wanted = new URLSearchParams(location.search).get('buy');
if (wanted) {
  document.getElementById('buy').scrollIntoView();
  const pack = billing.packs.find((p) => p.id === wanted);
  if (pack && billing.paymentsEnabled) buy(pack);
  history.replaceState(null, '', '/account');
}
