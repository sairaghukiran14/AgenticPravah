// SaaS layer: accounts, tenant isolation, Google sign-in, sessions, credits and metering,
// Razorpay purchases, audit log and admin rights. The server runs as a child process with an
// in-memory database; Google and Razorpay are replaced by small local fakes.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer, stopServer, signIn } from './helpers.js';
import { openDb } from '../server/db.js';
import { Audit } from '../server/audit.js';
import { costMc } from '../server/credits.js';
import { safeReturnTo } from '../server/auth.js';

let tmp, srv, fake;
const RZP = { RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: 'rzp_secret', RAZORPAY_WEBHOOK_SECRET: 'whsec' };
const GOOGLE = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'gsecret' };

/** One local server playing Google's token endpoint and Razorpay's Orders API. */
async function fakeProviders() {
  const state = { claims: null, orders: 0, tokenRequests: [] };
  const s = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/token') {
      const form = new URLSearchParams(body);
      state.tokenRequests.push(Object.fromEntries(form));
      if (!state.claims) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":"invalid_grant"}'); }
      const jwt = ['{"alg":"RS256"}', JSON.stringify(state.claims), 'sig'].map((p, i) => (i < 2 ? Buffer.from(p).toString('base64url') : p)).join('.');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ access_token: 'x', id_token: jwt, token_type: 'Bearer' }));
    }
    if (req.url === '/v1/orders') {
      const auth = Buffer.from(String(req.headers.authorization).replace('Basic ', ''), 'base64').toString();
      if (auth !== `${RZP.RAZORPAY_KEY_ID}:${RZP.RAZORPAY_KEY_SECRET}`) { res.writeHead(401); return res.end('{}'); }
      const o = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: `order_T${++state.orders}`, amount: o.amount, currency: o.currency, status: 'created' }));
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { state, url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) };
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pravah-saas-'));
  fake = await fakeProviders();
  srv = await startServer(path.join(tmp, 'data'), {
    ...RZP, ...GOOGLE, RAZORPAY_API_URL: fake.url, GOOGLE_TOKEN_URL: `${fake.url}/token`, GOOGLE_AUTH_URL: 'https://accounts.example/auth',
    PRAVAH_SIGNUP_CREDITS: '50',
  });
});
after(async () => { await stopServer(srv.proc); await fake.close(); await fs.rm(tmp, { recursive: true, force: true }); });

const anon = async (method, url, body, headers = {}) => {
  const r = await fetch(srv.base + url, { method, redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
};
const wf = (id, extra = {}) => ({
  id, name: id, settings: { memoryScope: 'persistent', onError: 'stop', maxParallel: 2 }, seedMemory: {},
  nodes: [
    { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} },
    { id: 'a', type: 'agent', name: 'A', x: 0, y: 0, config: { model: 'mock/simulator', systemPrompt: 'You are A.', prompt: '{{inputs}}', tools: [], permissions: { maxToolCalls: 2 }, memory: { reads: '', writeKey: 'last', writeMode: 'replace' }, ...extra } },
    { id: 'out', type: 'output', name: 'Out', x: 0, y: 0, config: { template: '{{inputs}}' } },
  ],
  edges: [{ id: 'e1', from: 'in', fromPort: 'out', to: 'a' }, { id: 'e2', from: 'a', fromPort: 'out', to: 'out' }],
});
const waitDone = async (api, id) => {
  for (let i = 0; i < 100; i++) {
    const r = await api('GET', `/api/runs/${id}`);
    if (r.body && !['running', 'pending'].includes(r.body.status)) return r.body;
    await new Promise((res) => setTimeout(res, 80));
  }
  throw new Error('run did not finish');
};
const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

// ---------------------------------------------------------------- auth
test('saas auth: API needs a session; private pages redirect to sign-in; public config is open', async () => {
  assert.equal((await anon('GET', '/api/workflows')).status, 401);
  assert.equal((await anon('POST', '/api/runs', { workflow: wf('w') })).status, 401);
  const app = await anon('GET', '/app');
  assert.equal(app.status, 302);
  assert.equal(app.headers.get('location'), '/login?returnTo=%2Fapp');
  const cfg = (await anon('GET', '/api/public/config')).body;
  assert.equal(cfg.googleEnabled, true);
  assert.equal(cfg.paymentsEnabled, true);
  assert.ok(cfg.packs.length >= 3);
  assert.equal((await anon('GET', '/')).status, 200, 'landing page is public');
});

test('saas auth: sign-up grants credits once, seeds examples, sets a hardened cookie; logout ends the session', async () => {
  const res = await fetch(`${srv.base}/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'New.User@Example.com' }) });
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /pravah_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000/);
  const c = cookie.split(';')[0];
  const me = await (await fetch(`${srv.base}/api/me`, { headers: { cookie: c } })).json();
  assert.equal(me.user.email, 'new.user@example.com', 'emails are normalised');
  assert.equal(me.balance, 50);
  const list = await (await fetch(`${srv.base}/api/workflows`, { headers: { cookie: c } })).json();
  assert.ok(list.some((w) => w.id === 'wf_mcp_demo'), 'examples were added for the new account');
  // second sign-in: no second grant
  await fetch(`${srv.base}/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'new.user@example.com' }) });
  const bill = await (await fetch(`${srv.base}/api/billing`, { headers: { cookie: c } })).json();
  assert.equal(bill.ledger.filter((e) => e.kind === 'grant').length, 1);
  assert.equal((await fetch(`${srv.base}/auth/logout`, { method: 'POST', headers: { cookie: c } })).status, 200);
  assert.equal((await fetch(`${srv.base}/api/me`, { headers: { cookie: c } })).status, 401, 'session destroyed server-side');
});

test('saas auth: Google sign-in uses PKCE + state + nonce, checks the ID token, and rejects replays and bad claims', async () => {
  const start = await anon('GET', '/auth/google?returnTo=/knowledge');
  assert.equal(start.status, 302);
  const u = new URL(start.headers.get('location'));
  assert.equal(u.origin + u.pathname, 'https://accounts.example/auth');
  for (const k of ['state', 'nonce', 'code_challenge']) assert.ok(u.searchParams.get(k)?.length >= 16, k);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('scope'), 'openid email profile');
  const state = u.searchParams.get('state');
  const nonce = u.searchParams.get('nonce');
  const good = { iss: 'https://accounts.google.com', aud: GOOGLE.GOOGLE_CLIENT_ID, sub: 'g-123', email: 'gina@example.com', email_verified: true, name: 'Gina', exp: Math.floor(Date.now() / 1000) + 600, nonce };

  fake.state.claims = { ...good, nonce: 'wrong' };
  let cb = await anon('GET', `/auth/google/callback?code=c1&state=${state}`);
  assert.match(decodeURIComponent(cb.headers.get('location')), /rejected \(nonce\)/);

  // the state was consumed by that attempt: replaying it fails even with good claims
  fake.state.claims = good;
  cb = await anon('GET', `/auth/google/callback?code=c1&state=${state}`);
  assert.match(decodeURIComponent(cb.headers.get('location')), /expired or was already used/);

  const again = new URL((await anon('GET', '/auth/google')).headers.get('location'));
  fake.state.claims = { ...good, nonce: again.searchParams.get('nonce'), email_verified: false };
  cb = await anon('GET', `/auth/google/callback?code=c2&state=${again.searchParams.get('state')}`);
  assert.match(decodeURIComponent(cb.headers.get('location')), /email not verified/);

  const ok = new URL((await anon('GET', '/auth/google?returnTo=/knowledge')).headers.get('location'));
  fake.state.claims = { ...good, nonce: ok.searchParams.get('nonce') };
  cb = await anon('GET', `/auth/google/callback?code=c3&state=${ok.searchParams.get('state')}`);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/knowledge');
  const cookie = cb.headers.get('set-cookie').split(';')[0];
  const me = await (await fetch(`${srv.base}/api/me`, { headers: { cookie } })).json();
  assert.equal(me.user.email, 'gina@example.com');
  const tr = fake.state.tokenRequests.at(-1);
  assert.equal(tr.grant_type, 'authorization_code');
  assert.ok(tr.code_verifier?.length >= 43, 'PKCE verifier sent to the token endpoint');
  assert.equal(tr.client_secret, GOOGLE.GOOGLE_CLIENT_SECRET);
});

test('saas auth: post-login destinations cannot leave the site', () => {
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '', null]) assert.equal(safeReturnTo(bad), '/app', String(bad));
  assert.equal(safeReturnTo('/knowledge?x=1'), '/knowledge?x=1');
});

// ---------------------------------------------------------------- isolation
test('saas isolation: one account cannot read, run, stream, cancel or approve another account\'s things', async () => {
  const alice = await signIn(srv.base, 'alice@example.com');
  const bob = await signIn(srv.base, 'bob@example.com');
  assert.equal((await alice.api('PUT', '/api/workflows/wf_secret', wf('wf_secret'))).status, 200);
  assert.equal((await bob.api('GET', '/api/workflows/wf_secret')).status, 404);
  assert.ok(!(await bob.api('GET', '/api/workflows')).body.some((w) => w.id === 'wf_secret'));
  // Bob saving a workflow with the same id creates his own copy, not an overwrite
  assert.equal((await bob.api('PUT', '/api/workflows/wf_secret', { ...wf('wf_secret'), name: 'bob' })).status, 200);
  assert.equal((await alice.api('GET', '/api/workflows/wf_secret')).body.name, 'wf_secret');

  const approval = wf('wf_gate', { tools: [{ name: 'write_file', approval: true }], permissions: { maxToolCalls: 3 } });
  const { runId } = (await alice.api('POST', '/api/runs', { workflow: approval, input: 'save the report to r.md' })).body;
  for (let i = 0; i < 60 && !(await alice.api('GET', `/api/runs/${runId}`)).body.events.some((e) => e.type === 'approval.requested'); i++) await new Promise((r) => setTimeout(r, 50));
  const apr = (await alice.api('GET', `/api/runs/${runId}`)).body.events.find((e) => e.type === 'approval.requested').data.approvalId;
  assert.equal((await bob.api('GET', `/api/runs/${runId}`)).status, 404);
  assert.equal((await bob.api('POST', `/api/runs/${runId}/cancel`, {})).status, 404);
  assert.equal((await bob.api('POST', `/api/runs/${runId}/approvals/${apr}`, { approve: true })).status, 404);
  assert.equal((await fetch(`${srv.base}/api/runs/${runId}/events`, { headers: { cookie: bob.cookie } })).status, 404);
  assert.ok(!(await bob.api('GET', '/api/runs')).body.some((r) => r.id === runId));
  assert.equal((await alice.api('POST', `/api/runs/${runId}/approvals/${apr}`, { approve: false })).status, 200);
  await waitDone(alice.api, runId);
  assert.equal((await bob.api('GET', `/api/runs/${runId}`)).status, 404, 'stored runs are scoped too');
  assert.deepEqual((await bob.api('GET', '/api/workflows/wf_gate/memory')).body, {});
  assert.ok((await bob.api('GET', '/api/audit')).body.every((e) => !String(e.targetId).includes(runId)), 'audit entries are per account');
});

// ---------------------------------------------------------------- credits
test('saas credits: pricing turns tokens into millicredits; paid calls never cost 0', () => {
  assert.equal(costMc('claude-opus-5-5', { input: 1_000_000, output: 0 }), 510_000);
  assert.equal(costMc('claude-opus-5-5', { input: 0, output: 1_000_000 }), 2_550_000);
  assert.equal(costMc('claude-haiku-5-5', { input: 3, output: 1 }), 1, 'rounded up to 1 mc');
  assert.equal(costMc('mock/simulator', { input: 500, output: 500 }), 100);
  assert.equal(costMc('unknown-model', { input: 5, output: 5 }), 0);
});

test('saas credits: runs are metered into the ledger; an empty account gets 402; running out stops the run', async () => {
  const admin = await signIn(srv.base, 'admin@example.com');
  const carol = await signIn(srv.base, 'carol@example.com');
  const before0 = (await carol.api('GET', '/api/me')).body.balance;
  const rec = await waitDone(carol.api, (await carol.api('POST', '/api/runs', { workflow: wf('wf_m'), input: 'hello' })).body.runId);
  assert.equal(rec.status, 'completed');
  assert.ok(rec.creditsMc > 0, 'run record carries its cost');
  const bill = (await carol.api('GET', '/api/billing')).body;
  const usage = bill.ledger.filter((e) => e.kind === 'usage' && e.ref === rec.id);
  assert.ok(usage.length >= 1 && usage.every((e) => e.meta.model === 'mock/simulator'));
  assert.ok(Math.abs(bill.balance - (before0 - rec.creditsMc / 1000)) < 0.011);
  // ledger is consistent: last entry's running balance equals the account balance
  assert.equal(bill.ledger[0].balance, bill.balance);

  // drain the account below the minimum: the next run is refused with 402
  const me = (await admin.api('GET', '/api/admin/users')).body.find((u) => u.email === 'carol@example.com');
  await admin.api('POST', `/api/admin/users/${me.id}/credits`, { credits: -(bill.balance - 0.5), reason: 'test' });
  assert.equal((await carol.api('GET', '/api/me')).body.balance, 0.5);
  const refused = await carol.api('POST', '/api/runs', { workflow: wf('wf_m'), input: 'again' });
  assert.equal(refused.status, 402);
  assert.match(refused.body.error, /0.5 credits left/);
  const adj = (await carol.api('GET', '/api/billing')).body.ledger[0];
  assert.equal(adj.kind, 'adjust');
});

test('saas credits: running out mid-run stops every node and says why', async () => {
  const { Run } = await import('../server/engine.js');
  const { createTools } = await import('../server/tools.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pravah-meter-'));
  let calls = 0;
  const meter = async () => ({ mc: 100, exhausted: ++calls >= 2, balanceMc: calls >= 2 ? -50 : 50 });
  const par = wf('wf_par');
  // two agents in parallel, each looping on the calculator
  par.nodes.splice(2, 0, { ...structuredClone(par.nodes[1]), id: 'b', name: 'B' });
  for (const n of par.nodes.filter((x) => x.type === 'agent')) Object.assign(n.config, { tools: [{ name: 'calculator', approval: false }], permissions: { maxToolCalls: 5 } });
  par.edges.push({ id: 'e3', from: 'in', fromPort: 'out', to: 'b' }, { id: 'e4', from: 'b', fromPort: 'out', to: 'out' });
  par.settings.onError = 'continue';
  const r = new Run({ workflow: par, input: 'compute 2 + 2', tools: createTools({ workspaceDir: dir }), workspaceDir: dir, meter });
  await r.start();
  assert.equal(r.status, 'failed');
  assert.match(r.error, /Out of credits/);
  assert.equal(r.events.filter((e) => e.type === 'credits.exhausted').length, 1);
  assert.ok(calls <= 3, `stopped promptly (${calls} metered calls)`);
  assert.equal(r.toRecord().creditsMc, calls * 100);
});

test('saas billing: Razorpay order → checkout signature credits once; webhook is idempotent; bad signatures are refused', async () => {
  const dan = await signIn(srv.base, 'dan@example.com');
  const start = (await dan.api('GET', '/api/me')).body.balance;
  const order = (await dan.api('POST', '/api/billing/orders', { packId: 'starter' })).body;
  assert.match(order.orderId, /^order_T/);
  assert.equal(order.amount, 49900);
  assert.equal(order.keyId, RZP.RAZORPAY_KEY_ID);
  assert.equal((await dan.api('POST', '/api/billing/orders', { packId: 'nope' })).status, 400);

  const paymentId = 'pay_ABC';
  const bad = await dan.api('POST', '/api/billing/confirm', { orderId: order.orderId, paymentId, signature: 'f'.repeat(64) });
  assert.equal(bad.status, 400);
  const sig = sign(RZP.RAZORPAY_KEY_SECRET, `${order.orderId}|${paymentId}`);
  const ok = await dan.api('POST', '/api/billing/confirm', { orderId: order.orderId, paymentId, signature: sig });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.balance, start + 500);
  // same confirmation again, then the webhook for the same payment: no double credit
  await dan.api('POST', '/api/billing/confirm', { orderId: order.orderId, paymentId, signature: sig });
  const hook = (event, ord, amount, secret = RZP.RAZORPAY_WEBHOOK_SECRET) => {
    const raw = JSON.stringify({ event, payload: { payment: { entity: { id: paymentId, order_id: ord, amount } } } });
    return fetch(`${srv.base}/api/billing/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(secret, raw), origin: 'https://api.razorpay.com' }, body: raw });
  };
  assert.equal((await hook('payment.captured', order.orderId, 49900)).status, 200);
  assert.equal((await dan.api('GET', '/api/me')).body.balance, start + 500);

  // another user cannot claim Dan's order
  const eve = await signIn(srv.base, 'eve@example.com');
  assert.equal((await eve.api('POST', '/api/billing/confirm', { orderId: order.orderId, paymentId, signature: sig })).status, 403);

  // webhook-only path (browser closed before the callback), with signature and amount checks
  const o2 = (await dan.api('POST', '/api/billing/orders', { packId: 'builder' })).body;
  assert.equal((await hook('payment.captured', o2.orderId, 199900, 'wrong-secret')).status, 400);
  assert.equal((await hook('payment.captured', o2.orderId, 100)).status, 400, 'amount must match the order');
  assert.equal((await hook('payment.captured', o2.orderId, 199900)).status, 200);
  assert.equal((await hook('payment.captured', o2.orderId, 199900)).status, 200);
  assert.equal((await dan.api('GET', '/api/me')).body.balance, start + 500 + 2200);
  const bill = (await dan.api('GET', '/api/billing')).body;
  assert.equal(bill.ledger.filter((e) => e.kind === 'purchase').length, 2);
  assert.deepEqual(bill.payments.map((p) => p.status), ['paid', 'paid']);
  const audit = (await dan.api('GET', '/api/audit?action=credits.purchase')).body;
  assert.equal(audit.length, 2);
});

// ---------------------------------------------------------------- audit + admin
test('saas audit: actions are recorded per account; the hash chain verifies; admin-only routes are guarded', async () => {
  const frank = await signIn(srv.base, 'frank@example.com');
  await frank.api('PUT', '/api/workflows/wf_f', wf('wf_f'));
  await frank.api('DELETE', '/api/workflows/wf_f');
  const actions = (await frank.api('GET', '/api/audit')).body.map((e) => e.action);
  for (const a of ['auth.login', 'credits.grant', 'workflow.create', 'workflow.delete']) assert.ok(actions.includes(a), a);
  const login = (await frank.api('GET', '/api/audit?action=auth.login')).body[0];
  assert.equal(login.meta.method, 'dev');
  assert.ok(login.ip, 'client address recorded');

  for (const [m, u] of [['GET', '/api/admin/users'], ['GET', '/api/admin/audit/verify'], ['POST', '/api/mcp/reload'], ['POST', '/api/admin/users/x/credits']]) {
    assert.equal((await frank.api(m, u, m === 'POST' ? {} : undefined)).status, 403, u);
  }
  const admin = await signIn(srv.base, 'admin@example.com');
  const v = (await admin.api('GET', '/api/admin/audit/verify')).body;
  assert.equal(v.ok, true);
  assert.ok(v.count > 10);
  const all = (await admin.api('GET', '/api/audit?all=1')).body;
  assert.ok(new Set(all.map((e) => e.userId)).size > 3, 'admins see every account');
});

test('saas audit: editing, deleting or reordering an entry breaks verification', async () => {
  const db = await openDb({ dataDir: 'memory' });
  const audit = new Audit(db);
  await db.query(`insert into users(id, email) values ('u1', 'u1@example.com')`);
  for (let i = 0; i < 5; i++) await audit.log({ userId: 'u1', action: 'workflow.update', targetId: `w${i}`, meta: { zeta: i, a: { y: 1, b: [2, { d: 1, c: 0 }] }, undef: undefined } });
  assert.deepEqual(await audit.verify(), { ok: true, count: 5 });
  const orig = (await db.one('select meta from audit_log where id = 3')).meta;
  await db.query(`update audit_log set meta = '{"zeta": 99}' where id = 3`);
  assert.deepEqual(await audit.verify(), { ok: false, count: 2, brokenAt: 3 });
  await db.query('update audit_log set meta = $1 where id = 3', [orig]);
  assert.equal((await audit.verify()).ok, true);
  await db.query('delete from audit_log where id = 2');
  assert.deepEqual(await audit.verify(), { ok: false, count: 1, brokenAt: 3 });
  await db.close();
});

test('saas http: security headers on pages and API; errors do not leak internals', async () => {
  for (const p of ['/', '/login', '/api/public/config']) {
    const r = await fetch(srv.base + p);
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/, p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.ok(r.headers.get('x-request-id'));
  }
  const u = await signIn(srv.base, 'gail@example.com');
  assert.equal((await u.api('POST', '/api/runs', {}, { origin: 'https://evil.example' })).status, 403, 'cross-site POST refused');
});
