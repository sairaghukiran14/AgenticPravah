// Credits: pricing, metering and purchases (Razorpay).
//
// Unit: 1 credit = ₹1 of list price. Balances and ledger amounts are integers in millicredits
// (1 credit = 1000 mc), so per-call charges of fractions of a credit add up exactly.
// Every change of balance is one atomic UPDATE plus one credit_ledger row in the same
// transaction; the ledger's running balance must always equal users.balance_mc.
//
// Purchases: the browser asks for an order for a credit pack, pays in Razorpay Checkout, and we
// credit the account when EITHER the Checkout callback's signature verifies OR Razorpay's webhook
// (payment.captured / order.paid) arrives with a valid signature, whichever comes first. A
// purchase is credited once per order: payments.status and a unique ledger index both guard it.
import crypto from 'node:crypto';

const MC = 1000;

// Credits per 1M tokens. Derived from the provider's USD list price × ₹85/USD × 1.5 and rounded;
// override with PRAVAH_PRICING_JSON='{"claude-opus-5-5":{"input":510,"output":2550},…}'.
export const DEFAULT_PRICING = {
  'claude-fable-5-2': { input: 1020, output: 5100 },
  'claude-opus-5-5': { input: 510, output: 2550 },
  'claude-sonnet-5-5': { input: 255, output: 1275 },
  'claude-haiku-5-5': { input: 13, output: 64 },
  'mock/simulator': { perCall: 0.1 },        // the offline demo model: a token charge so runs are visible in the ledger
  'voyage-embed': { input: 8 },              // embeddings, per 1M tokens
  'voyage-rerank': { input: 7 },             // reranking, per 1M tokens
};

export const PACKS = [
  { id: 'starter', name: 'Starter', credits: 500, amount: 49900, currency: 'INR', blurb: 'Try real Claude workflows' },
  { id: 'builder', name: 'Builder', credits: 2200, amount: 199900, currency: 'INR', blurb: '10% bonus credits', popular: true },
  { id: 'scale', name: 'Scale', credits: 9600, amount: 799900, currency: 'INR', blurb: '20% bonus credits' },
];

export const MIN_START_CREDITS = 1; // a run needs at least this much balance to start

export function pricing(env = process.env) {
  let extra = {};
  try { extra = env.PRAVAH_PRICING_JSON ? JSON.parse(env.PRAVAH_PRICING_JSON) : {}; } catch { /* ignore bad override */ }
  return { ...DEFAULT_PRICING, ...extra };
}

/** Cost of one model call in millicredits (rounded up; never 0 for a paid model). */
export function costMc(model, usage, table = pricing()) {
  const p = table[model] || (String(model).startsWith('claude') ? table['claude-opus-5-5'] : null);
  if (!p) return 0;
  if (p.perCall != null) return Math.ceil(p.perCall * MC);
  const credits = ((usage.input || 0) * (p.input || 0) + (usage.output || 0) * (p.output || 0)) / 1e6;
  return credits > 0 ? Math.max(1, Math.ceil(credits * MC)) : 0;
}

export const mcToCredits = (mc) => Math.floor(Number(mc) / 10) / 100;

export class Credits {
  constructor({ db, audit, razorpay = razorpayConfig() }) {
    this.db = db;
    this.audit = audit;
    this.rzp = razorpay;
  }

  async balanceMc(userId) { return Number((await this.db.one('select balance_mc from users where id=$1', [userId]))?.balance_mc ?? 0); }

  /** Add or remove credits with a ledger entry. Returns the new balance (mc). */
  async apply(userId, deltaMc, kind, ref = '', meta = {}, q = null) {
    const run = async (qq) => {
      const [u] = await qq('update users set balance_mc = balance_mc + $2 where id=$1 returning balance_mc', [userId, Math.round(deltaMc)]);
      if (!u) throw Object.assign(new Error('No such user'), { status: 404 });
      await qq('insert into credit_ledger(user_id, delta_mc, balance_mc, kind, ref, meta) values ($1,$2,$3,$4,$5,$6)', [userId, Math.round(deltaMc), u.balance_mc, kind, ref, meta]);
      return Number(u.balance_mc);
    };
    return q ? run(q) : this.db.tx(run);
  }

  /**
   * Meter one model (or embedding) call for a run. The call already happened, so the balance may go
   * below zero by at most one call; the caller stops the run when the result says so.
   */
  async charge(userId, { runId, model, usage }) {
    const mc = costMc(model, usage);
    if (!mc) return { mc: 0, balanceMc: await this.balanceMc(userId), exhausted: false };
    const balanceMc = await this.apply(userId, -mc, 'usage', runId || '', { model, input: usage.input || 0, output: usage.output || 0 });
    return { mc, balanceMc, exhausted: balanceMc <= 0 };
  }

  async ledger(userId, { limit = 50 } = {}) {
    return this.db.query(`select id, delta_mc as "deltaMc", balance_mc as "balanceMc", kind, ref, meta, created_at as "createdAt"
      from credit_ledger where user_id=$1 order by id desc limit $2`, [userId, Math.min(200, limit)]);
  }

  /** Usage per day and per model for the last N days (account page chart). */
  async usageSummary(userId, days = 30) {
    return this.db.query(`select date_trunc('day', created_at) as day, meta->>'model' as model, -sum(delta_mc)::bigint as mc, count(*)::int as calls
      from credit_ledger where user_id=$1 and kind='usage' and created_at > now() - make_interval(days => $2)
      group by 1, 2 order by 1`, [userId, days]);
  }

  // ------------------------------------------------------------ Razorpay
  get paymentsEnabled() { return !!(this.rzp.keyId && this.rzp.keySecret); }

  async createOrder(user, packId, req = {}) {
    const pack = PACKS.find((p) => p.id === packId);
    if (!pack) throw Object.assign(new Error('Unknown credit pack'), { status: 400 });
    if (!this.paymentsEnabled) throw Object.assign(new Error('Payments are not configured (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET)'), { status: 503 });
    const res = await fetch(`${this.rzp.apiUrl}/v1/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${this.rzp.keyId}:${this.rzp.keySecret}`).toString('base64')}` },
      body: JSON.stringify({ amount: pack.amount, currency: pack.currency, receipt: `${user.id}:${pack.id}`.slice(0, 40), notes: { user_id: user.id, pack_id: pack.id } }),
    });
    const order = await res.json().catch(() => ({}));
    if (!res.ok || !order.id) throw Object.assign(new Error(`Could not start the payment (${order?.error?.description || res.status})`), { status: 502 });
    await this.db.query('insert into payments(order_id, user_id, pack_id, amount, currency, credits) values ($1,$2,$3,$4,$5,$6)',
      [order.id, user.id, pack.id, pack.amount, pack.currency, pack.credits]);
    await this.audit?.log({ userId: user.id, action: 'payment.order', targetType: 'payment', targetId: order.id, meta: { pack: pack.id, amount: pack.amount, currency: pack.currency }, req });
    return { orderId: order.id, amount: pack.amount, currency: pack.currency, keyId: this.rzp.keyId, pack };
  }

  /** Checkout callback: razorpay_signature = HMAC_SHA256(order_id + "|" + payment_id, key_secret). */
  async confirmCheckout(user, { orderId, paymentId, signature }, req = {}) {
    const expected = hmac(this.rzp.keySecret, `${orderId}|${paymentId}`);
    if (!safeEqual(expected, signature)) {
      await this.audit?.log({ userId: user.id, action: 'payment.failed', targetType: 'payment', targetId: String(orderId || ''), meta: { reason: 'bad signature' }, req });
      throw Object.assign(new Error('Payment could not be verified'), { status: 400 });
    }
    return this.fulfil(String(orderId), String(paymentId), { expectUserId: user.id, via: 'checkout', req });
  }

  /** Webhook: X-Razorpay-Signature = HMAC_SHA256(raw body, webhook secret). */
  async webhook(rawBody, signature) {
    if (!this.rzp.webhookSecret) throw Object.assign(new Error('Webhook secret not configured'), { status: 503 });
    if (!safeEqual(hmac(this.rzp.webhookSecret, rawBody), signature)) throw Object.assign(new Error('Bad signature'), { status: 400 });
    const ev = JSON.parse(rawBody.toString('utf8'));
    const pay = ev?.payload?.payment?.entity;
    const order = ev?.payload?.order?.entity;
    if (ev.event === 'payment.captured' && pay?.order_id) return this.fulfil(pay.order_id, pay.id, { via: 'webhook', amount: pay.amount });
    if (ev.event === 'order.paid' && order?.id) return this.fulfil(order.id, pay?.id || '', { via: 'webhook', amount: order.amount_paid });
    if (ev.event === 'payment.failed' && pay?.order_id) {
      const row = await this.db.one(`update payments set status='failed' where order_id=$1 and status='created' returning user_id`, [pay.order_id]);
      if (row) await this.audit?.log({ userId: row.user_id, actor: 'system', action: 'payment.failed', targetType: 'payment', targetId: pay.order_id, meta: { reason: pay.error_description || 'failed' } });
      return { ok: true, ignored: !row };
    }
    return { ok: true, ignored: true };
  }

  /** Credit an order exactly once. */
  async fulfil(orderId, paymentId, { expectUserId, via, amount, req } = {}) {
    const result = await this.db.tx(async (q) => {
      const [p] = await q('select * from payments where order_id=$1 for update', [orderId]);
      if (!p) throw Object.assign(new Error('Unknown order'), { status: 404 });
      if (expectUserId && p.user_id !== expectUserId) throw Object.assign(new Error('This order belongs to another account'), { status: 403 });
      if (p.status === 'paid') return { already: true, userId: p.user_id, credits: p.credits };
      if (amount != null && Number(amount) !== Number(p.amount)) throw Object.assign(new Error('Paid amount does not match the order'), { status: 400 });
      await q(`update payments set status='paid', payment_id=$2, paid_at=now() where order_id=$1`, [orderId, paymentId]);
      const balanceMc = await this.apply(p.user_id, p.credits * MC, 'purchase', orderId, { pack: p.pack_id, paymentId, via }, q);
      return { already: false, userId: p.user_id, credits: p.credits, balanceMc };
    });
    if (!result.already) {
      await this.audit?.log({ userId: result.userId, actor: via === 'webhook' ? 'system' : 'user', action: 'credits.purchase', targetType: 'payment', targetId: orderId, meta: { credits: result.credits, via }, req });
    }
    return { ok: true, ...result };
  }

  async payments(userId) {
    return this.db.query(`select order_id as "orderId", pack_id as "packId", amount, currency, credits, status, created_at as "createdAt", paid_at as "paidAt"
      from payments where user_id=$1 order by created_at desc limit 50`, [userId]);
  }
}

export function razorpayConfig(env = process.env) {
  return {
    keyId: env.RAZORPAY_KEY_ID || '',
    keySecret: env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || '',
    apiUrl: (env.RAZORPAY_API_URL || 'https://api.razorpay.com').replace(/\/$/, ''),
  };
}

const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
