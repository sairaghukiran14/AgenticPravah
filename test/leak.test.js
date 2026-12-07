// Security sweep: every API route is checked for sign-in, admin and cross-origin rules (the route list
// is read from server.js, so a new route cannot skip these checks); a second account attacks every
// object of the first and no response may contain the first account's data; the file sandbox is
// per account; errors, static files, headers, sessions, payments and rate limits behave.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer, stopServer, signIn, ROOT } from './helpers.js';
import { createTools } from '../server/tools.js';
import { McpManager, loadMcpConfig } from '../server/mcp.js';

const MARK = 'ZEBRA-SECRET-7731';
let tmp, srv, A, B, admin, meA;
const seenByB = []; // every response body account B received

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pravah-leak-'));
  srv = await startServer(path.join(tmp, 'data'), { PRAVAH_AUTH_RATE: '12' });
  A = await signIn(srv.base, 'alice@example.com');
  const b = await signIn(srv.base, 'bob@example.com');
  B = { ...b, api: async (...args) => { const r = await b.api(...args); seenByB.push(JSON.stringify(r.body)); return r; } };
  admin = await signIn(srv.base, 'admin@example.com');
  meA = (await A.api('GET', '/api/me')).body.user;
});
after(async () => { if (srv) await stopServer(srv.proc); if (tmp) await fs.rm(tmp, { recursive: true, force: true }); });

const raw = (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, method, headers }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: d }));
  });
  req.on('error', reject);
  if (body) req.write(body);
  req.end();
});
const waitFor = async (fn, ms = 8000) => {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 80)); }
};

/** Every route declared in server.js, with its access flags. */
async function declaredRoutes() {
  const src = await fs.readFile(path.join(ROOT, 'server/server.js'), 'utf8');
  const parts = src.split(/\nroute\(/).slice(1);
  return parts.map((p) => {
    const m = /^'(\w+)', '([^']+)'/.exec(p);
    // a definition is its first line, or runs to the first unindented line that closes it with ");"
    const lines = p.split('\n');
    let end = 0;
    if (!/\);\s*$/.test(lines[0])) end = lines.findIndex((l, i) => i > 0 && (/^\S.*\);\s*$/.test(l) || /[)}], \{[^}]*\}\);\s*$/.test(l)));
    const chunk = lines.slice(0, end + 1).join('\n');
    return { method: m[1], path: m[2], public: /public: true/.test(chunk), admin: /admin: true/.test(chunk), crossOrigin: /crossOrigin: true/.test(chunk) };
  });
}
const fill = (p) => p.replace(/:(\w+)/g, (_, k) => `${k}_x`);

test('sweep routes: every non-public route needs a session, admin routes need an admin, non-GET refuses other origins', async () => {
  const routes = await declaredRoutes();
  assert.ok(routes.length >= 35, `found ${routes.length} routes`);
  assert.deepEqual(routes.filter((r) => r.public).map((r) => `${r.method} ${r.path}`).sort(), ['GET /api/public/config', 'POST /api/billing/webhook'], 'only these routes are public');
  const admins = routes.filter((r) => r.admin).map((r) => r.path);
  for (const p of ['/api/admin/audit/verify', '/api/admin/users', '/api/admin/users/:id/credits', '/api/admin/users/:id/disable', '/api/mcp', '/api/mcp/reload']) assert.ok(admins.includes(p), `${p} is admin-only`);

  for (const r of [...routes, { method: 'GET', path: '/api/runs/:id/events' }]) {
    const url = fill(r.path);
    const body = ['POST', 'PUT'].includes(r.method) ? '{}' : undefined;
    const anon = await raw(url, { method: r.method, headers: { 'content-type': 'application/json' }, body });
    if (!r.public) assert.equal(anon.status, 401, `${r.method} ${r.path} without a session → ${anon.status}`);
    if (r.admin) {
      const res = await raw(url, { method: r.method, headers: { 'content-type': 'application/json', cookie: B.cookie }, body });
      assert.equal(res.status, 403, `${r.method} ${r.path} as a normal user → ${res.status}`);
    }
    if (r.method !== 'GET' && !r.crossOrigin) {
      const res = await raw(url, { method: r.method, headers: { 'content-type': 'application/json', cookie: B.cookie, origin: 'https://evil.example' }, body });
      assert.equal(res.status, 403, `${r.method} ${r.path} from another origin → ${res.status}`);
    }
  }
  // sign-in endpoints refuse other origins too
  for (const p of ['/auth/dev-login', '/auth/logout']) {
    assert.equal((await raw(p, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"email":"x@example.com"}' })).status, 403, p);
  }
});

test('sweep tenancy: a second account cannot read, change, run, stream, search or delete anything of the first', async () => {
  // Account A: workflow with persistent memory, a finished run, a run waiting for approval, a document.
  const wf = {
    id: 'wf_alice_private', name: `Alice ${MARK}`, description: MARK, settings: { memoryScope: 'persistent', onError: 'stop', maxParallel: 2 }, seedMemory: { note: MARK },
    nodes: [
      { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: { defaultInput: MARK } },
      { id: 'a', type: 'agent', name: 'A', x: 0, y: 0, config: { model: 'mock/simulator', systemPrompt: `You keep ${MARK}.`, prompt: '{{inputs}}', tools: [], permissions: { maxToolCalls: 2 }, memory: { reads: '', writeKey: 'last', writeMode: 'replace' } } },
      { id: 'out', type: 'output', name: 'Out', x: 0, y: 0, config: { template: '{{inputs}}' } },
    ],
    edges: [{ id: 'e1', from: 'in', fromPort: 'out', to: 'a' }, { id: 'e2', from: 'a', fromPort: 'out', to: 'out' }],
  };
  assert.equal((await A.api('PUT', `/api/workflows/${wf.id}`, wf)).status, 200);
  const done = (await A.api('POST', '/api/runs', { workflowId: wf.id, input: `remember ${MARK}` })).body.runId;
  await waitFor(async () => (await A.api('GET', `/api/runs/${done}`)).body.status === 'completed');
  const gated = structuredClone(wf);
  gated.id = 'wf_alice_gated';
  gated.settings.memoryScope = 'run';
  gated.nodes[1].config.tools = [{ name: 'calculator', approval: true }];
  const live = (await A.api('POST', '/api/runs', { workflow: gated, input: `compute 2 + 2 ${MARK}` })).body.runId;
  const approvalId = await waitFor(async () => (await A.api('GET', `/api/runs/${live}`)).body.events.find((e) => e.type === 'approval.requested')?.data.approvalId);
  const col = (await A.api('POST', '/api/rag/collections', { name: 'zebra-private' })).body;
  const doc = (await A.api('POST', `/api/rag/collections/${col.id}/documents`, { title: `Plan ${MARK}`, text: `# Plan\n\nThe launch code is ${MARK}.`, mime: 'text/markdown' })).body;
  assert.ok(doc.id, 'document stored');
  const memA = (await A.api('GET', `/api/workflows/${wf.id}/memory`)).body;
  assert.match(JSON.stringify(memA), new RegExp(MARK), 'A has persistent memory');

  // Account B attacks every object by id.
  const notFound = async (method, url, body) => {
    const r = await B.api(method, url, body);
    assert.ok([400, 404].includes(r.status), `${method} ${url} → ${r.status}`);
  };
  assert.deepEqual((await B.api('GET', `/api/workflows/${wf.id}`)).status, 404);
  await notFound('GET', `/api/runs/${done}`);
  await notFound('GET', `/api/runs/${live}`);
  await notFound('POST', `/api/runs/${live}/cancel`, {});
  await notFound('POST', `/api/runs/${live}/approvals/${approvalId}`, { approve: true });
  await notFound('POST', '/api/runs', { workflowId: wf.id, input: 'x' });
  await notFound('GET', `/api/rag/collections/${col.id}/documents`);
  await notFound('POST', `/api/rag/collections/${col.id}/documents`, { title: 'x', text: 'y', mime: 'text/plain' });
  await notFound('DELETE', `/api/rag/documents/${doc.id}`);
  await notFound('DELETE', `/api/rag/collections/${col.id}`);
  for (const id of [done, live]) {
    const sse = await raw(`/api/runs/${id}/events`, { headers: { cookie: B.cookie } });
    assert.equal(sse.status, 404, 'cannot stream another account\'s run');
    seenByB.push(sse.text);
  }
  // writes by B land in B's own space and leave A's objects alone
  assert.equal((await B.api('PUT', `/api/workflows/${wf.id}`, { ...wf, name: 'Bob took over', description: '', seedMemory: {}, nodes: wf.nodes.map((n) => ({ ...n, config: { ...n.config, systemPrompt: 'x', defaultInput: '' } })) })).status, 200);
  assert.equal((await B.api('DELETE', `/api/workflows/${wf.id}/memory`)).status, 200);
  assert.equal((await B.api('DELETE', `/api/workflows/${wf.id}`)).status, 200);
  assert.equal((await A.api('GET', `/api/workflows/${wf.id}`)).body.name, `Alice ${MARK}`, 'A\'s workflow untouched');
  assert.deepEqual((await A.api('GET', `/api/workflows/${wf.id}/memory`)).body, memA, 'A\'s memory untouched');
  // listings and searches
  const bRuns = (await B.api('GET', '/api/runs')).body;
  assert.ok(!bRuns.some((r) => [done, live].includes(r.id)));
  assert.ok(!(await B.api('GET', '/api/workflows')).body.some((w) => w.id === 'wf_alice_gated'));
  assert.deepEqual((await B.api('GET', '/api/rag/collections')).body, []);
  assert.equal((await B.api('POST', '/api/rag/search', { query: 'launch code', collections: [col.id, 'zebra-private', '*'] })).body.sources.length, 0);
  const bAudit = (await B.api('GET', '/api/audit?all=1&userId=' + meA.id)).body;
  assert.ok(bAudit.every((e) => e.userId !== meA.id), 'a normal user cannot read another account\'s activity, even with all=1');
  await B.api('GET', '/api/billing');
  await B.api('GET', '/api/me');
  await B.api('GET', '/api/meta');
  // B's agent naming A's collection finds nothing
  const kb = structuredClone(wf);
  kb.id = 'wf_bob_kb'; kb.name = 'Bob'; kb.description = ''; kb.seedMemory = {}; kb.settings.memoryScope = 'run';
  kb.nodes[0].config.defaultInput = '';
  kb.nodes[1].config = { ...kb.nodes[1].config, systemPrompt: 'Answer.', knowledge: { collections: `${col.id}, zebra-private, *`, autoRetrieve: true }, tools: [{ name: 'knowledge_search', approval: false }], permissions: { maxToolCalls: 2, knowledge: '*' } };
  const bRun = (await B.api('POST', '/api/runs', { workflow: kb, input: 'what is the launch code' })).body.runId;
  await waitFor(async () => !['running', 'pending'].includes((await B.api('GET', `/api/runs/${bRun}`)).body.status));

  const leaked = seenByB.filter((t) => t && t.includes(MARK));
  assert.deepEqual(leaked, [], 'no response to account B contains account A\'s data');
  assert.ok(seenByB.length > 25);

  // A still controls its own live run
  assert.equal((await A.api('POST', `/api/runs/${live}/approvals/${approvalId}`, { approve: false })).status, 200);
});

test('sweep sandbox: file tools stay inside the account\'s folder; no run folder means no file access', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pravah-ws-'));
  try {
    const tools = createTools({ workspaceDir: null });
    const call = (name, input, dir) => tools.get(name).run(input, { workspaceDir: dir, permissions: {} });
    const dirA = path.join(root, 'usr_a');
    const dirB = path.join(root, 'usr_b');
    await call('write_file', { path: 'secret.txt', content: MARK }, dirA);
    assert.equal(await call('read_file', { path: 'secret.txt' }, dirA), MARK);
    await fs.mkdir(dirB, { recursive: true });
    for (const p of ['../usr_a/secret.txt', path.join(dirA, 'secret.txt'), '/etc/passwd', '..', '../../']) {
      await assert.rejects(call('read_file', { path: p }, dirB), /escapes the workspace/, p);
    }
    await assert.rejects(call('list_files', { path: '..' }, dirB), /escapes the workspace/);
    await fs.symlink(dirA, path.join(dirB, 'link'));
    await assert.rejects(call('read_file', { path: 'link/secret.txt' }, dirB), /escapes the workspace/);
    await assert.rejects(call('write_file', { path: 'link/x.txt', content: 'x' }, dirB), /escapes the workspace/);
    // the shared registry has no root of its own: a run without a folder gets no file access at all
    await assert.rejects(call('list_files', { path: '.' }, undefined), /no workspace/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }

  // through the server: an agent's file lands in its own account folder
  const wf = {
    id: 'wf_files', name: 'files', settings: { memoryScope: 'run', onError: 'stop', maxParallel: 1 }, seedMemory: {},
    nodes: [
      { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} },
      { id: 'a', type: 'agent', name: 'A', x: 0, y: 0, config: { model: 'mock/simulator', systemPrompt: 'You write reports.', prompt: '{{inputs}}', tools: [{ name: 'write_file', approval: false }], permissions: { maxToolCalls: 2 }, memory: { reads: '', writeKey: '', writeMode: 'replace' } } },
      { id: 'out', type: 'output', name: 'Out', x: 0, y: 0, config: { template: '{{inputs}}' } },
    ],
    edges: [{ id: 'e1', from: 'in', fromPort: 'out', to: 'a' }, { id: 'e2', from: 'a', fromPort: 'out', to: 'out' }],
  };
  const id = (await A.api('POST', '/api/runs', { workflow: wf, input: `${MARK} — save it to report.md` })).body.runId;
  await waitFor(async () => (await A.api('GET', `/api/runs/${id}`)).body.status === 'completed');
  const ws = path.join(tmp, 'ws');
  assert.match(await fs.readFile(path.join(ws, meA.id, 'report.md'), 'utf8'), new RegExp(MARK));
  await assert.rejects(fs.access(path.join(ws, 'report.md')), 'nothing is written to the shared root');
});

test('sweep errors: bad input gives 4xx with a plain message; nothing leaks stack traces or paths', async () => {
  const H = { 'content-type': 'application/json', cookie: B.cookie };
  const cases = [
    ['POST', '/api/workflows', '{not json', 400],
    ['PUT', '/api/workflows/wf_x', '[1,2', 400],
    ['GET', '/api/workflows/%E0%A4%A', undefined, 400],
    ['GET', '/api/workflows/..%2F..%2Fetc', undefined, 400],
    ['GET', '/api/runs/%00', undefined, 400],
    ['GET', '/api/runs/' + 'x'.repeat(300), undefined, 400],
    ['POST', '/api/rag/collections', '{"name":"<script>"}', 400],
    ['POST', '/api/rag/collections/col_nope/documents', '{"title":"x","text":"y","mime":"application/pdf"}', 404],
    ['POST', '/api/workflows', JSON.stringify({ name: 'x'.repeat(2_100_000) }), 413],
    ['GET', '/api/nope', undefined, 404],
    ['GET', '/%E0%A4%A', undefined, 400],
  ];
  for (const [method, url, body, want] of cases) {
    const r = await raw(url, { method, headers: H, body });
    assert.equal(r.status, want, `${method} ${url.slice(0, 60)} → ${r.status} ${r.text.slice(0, 120)}`);
    const j = JSON.parse(r.text);
    assert.equal(typeof j.error, 'string');
    assert.doesNotMatch(r.text, /\bat \w+ \(|node:internal|\/Users\/|\/home\/|server\/\w+\.js|SELECT |syntax error/i, `${url} leaks internals: ${r.text.slice(0, 200)}`);
  }
});

test('sweep static: no path escapes public/, shared/ or docs/; private pages need a session', async () => {
  for (const p of ['/../server/auth.js', '/%2e%2e/server/auth.js', '/shared/../server/db.js', '/shared/%2e%2e/server/db.js', '/docs/..%2fserver/auth.js',
    '/%2e%2e%2f%2e%2e%2fetc/passwd', '/.env', '/package.json', '/data/pg/PG_VERSION', '/test/helpers.js', '/js/..%5c..%5cserver%5cauth.js', '/node_modules/pg/package.json']) {
    const r = await raw(p);
    assert.ok([400, 403, 404].includes(r.status), `${p} → ${r.status}`);
    assert.doesNotMatch(r.text, /export (const|function|class)|root:x:0|"dependencies"/, `${p} served source`);
  }
  for (const p of ['/app', '/account', '/knowledge', '/account.html', '/knowledge.html', '/index.html']) {
    let r = await raw(p);
    assert.equal(r.status, 302, p);
    if (['/app', '/account', '/knowledge'].includes(r.headers.location)) r = await raw(r.headers.location); // page alias → its route
    assert.equal(r.status, 302, p);
    assert.match(r.headers.location, /^\/login\?returnTo=/, `${p} → ${r.headers.location}`);
  }
  assert.equal((await raw('/app', { headers: { cookie: B.cookie } })).status, 200);
  // a signed-in user's ?returnTo cannot point off-site
  for (const t of ['//evil.example', '/\\evil.example', 'https://evil.example', '/%2F%2Fevil.example']) {
    const r = await raw(`/login?returnTo=${encodeURIComponent(t)}`, { headers: { cookie: B.cookie } });
    assert.equal(r.status, 302);
    assert.ok(r.headers.location.startsWith('/') && !r.headers.location.startsWith('//') && !r.headers.location.startsWith('/\\'), `${t} → ${r.headers.location}`);
  }
});

test('sweep headers: pages, API and static files carry the security headers; API responses are not cached', async () => {
  for (const [p, h] of [['/', {}], ['/api/me', { cookie: B.cookie }], ['/js/site.js', {}], ['/api/public/config', {}], ['/api/nope', { cookie: B.cookie }]]) {
    const r = await raw(p, { headers: h });
    assert.match(r.headers['content-security-policy'] || '', /default-src 'self'.*frame-ancestors 'none'/, p);
    assert.match(r.headers['content-security-policy'], /object-src 'none'/);
    assert.doesNotMatch(r.headers['content-security-policy'], /script-src[^;]*'unsafe-(inline|eval)'/, 'no inline or eval scripts');
    assert.equal(r.headers['x-content-type-options'], 'nosniff', p);
    assert.equal(r.headers['x-frame-options'], 'DENY', p);
    assert.equal(r.headers['x-powered-by'], undefined);
    if (p.startsWith('/api/')) assert.equal(r.headers['cache-control'], 'no-store', p);
  }
  // no inline scripts in any page (the CSP would block them)
  for (const f of ['landing.html', 'login.html', 'index.html', 'account.html', 'knowledge.html']) {
    const html = await fs.readFile(path.join(ROOT, 'public', f), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, `${f} has an inline script`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${f} has an inline event handler`);
  }
});

test('sweep secrets: responses never contain session tokens, OAuth secrets or internal columns', async () => {
  const token = A.cookie.split('=')[1];
  const bodies = [];
  for (const u of ['/api/me', '/api/billing', '/api/audit', '/api/meta', '/api/runs', '/api/workflows', '/api/public/config']) bodies.push((await A.api('GET', u)).body);
  for (const u of ['/api/admin/users', '/api/audit?all=1']) bodies.push((await admin.api('GET', u)).body);
  const text = JSON.stringify(bodies);
  assert.ok(!text.includes(token), 'session token is never echoed');
  for (const k of ['id_hash', 'google_sub', 'code_verifier', '"nonce"', 'GOOGLE_CLIENT_SECRET', 'RAZORPAY_KEY_SECRET', 'keySecret', 'webhookSecret', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) {
    assert.ok(!text.includes(k), `responses mention ${k}`);
  }
  const meta = (await A.api('GET', '/api/meta')).body;
  assert.equal(meta.workspace, null, 'server paths are for admins only');
  assert.equal(meta.mcp.configFile, null);
  assert.ok(meta.mcp.servers.every((s) => !('target' in s) && !('error' in s) && !('stderr' in s)));
});

test('sweep sessions: forged, logged-out and disabled sessions are refused; admins cannot lock themselves out', async () => {
  for (const c of ['pravah_session=forged', `pravah_session=${'a'.repeat(43)}`, `pravah_session=${A.cookie.split('=')[1]}x`, '']) {
    assert.equal((await raw('/api/me', { headers: { cookie: c } })).status, 401, c);
  }
  const C = await signIn(srv.base, 'carol@example.com');
  const carol = (await C.api('GET', '/api/me')).body.user;
  // logout ends that session only
  const C2 = await signIn(srv.base, 'carol@example.com');
  assert.equal((await raw('/auth/logout', { method: 'POST', headers: { cookie: C2.cookie } })).status, 200);
  assert.equal((await C2.api('GET', '/api/me')).status, 401);
  assert.equal((await C.api('GET', '/api/me')).status, 200);
  // disabling ends every session and blocks new ones
  assert.equal((await admin.api('POST', `/api/admin/users/${carol.id}/disable`, { disabled: true })).status, 200);
  assert.equal((await C.api('GET', '/api/me')).status, 401);
  const again = await raw('/auth/dev-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"carol@example.com"}' });
  assert.equal(again.status, 403);
  assert.equal(again.headers['set-cookie'], undefined);
  // admin guard rails
  const adminMe = (await admin.api('GET', '/api/me')).body.user;
  assert.equal((await admin.api('POST', `/api/admin/users/${adminMe.id}/disable`, { disabled: true })).status, 400, 'cannot disable yourself');
  assert.equal((await admin.api('POST', '/api/admin/users/usr_nobody/credits', { credits: 10 })).status, 404);
  for (const v of [0, 'abc', 1e9, null]) assert.equal((await admin.api('POST', `/api/admin/users/${carol.id}/credits`, { credits: v })).status, 400, String(v));
});

test('sweep payments: unsigned webhooks and forged checkouts never add credits', async () => {
  const before = (await B.api('GET', '/api/me')).body.balance;
  const hook = await raw('/api/billing/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { order_id: 'order_x', id: 'pay_x', amount: 49900, status: 'captured' } } } }) });
  assert.ok([400, 503].includes(hook.status), `webhook without signature → ${hook.status}`);
  const forged = await B.api('POST', '/api/billing/confirm', { orderId: 'order_x', paymentId: 'pay_x', signature: 'deadbeef' });
  assert.ok([400, 503].includes(forged.status), `forged checkout → ${forged.status} ${JSON.stringify(forged.body)}`);
  assert.equal((await B.api('POST', '/api/billing/orders', { packId: 'starter' })).status, 503, 'orders need payment keys');
  assert.equal((await B.api('GET', '/api/me')).body.balance, before);
});

test('sweep rate limits: repeated sign-in attempts from one address are throttled', async () => {
  let limited = false;
  for (let i = 0; i < 20 && !limited; i++) {
    const r = await raw('/auth/dev-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `spam${i}@example.com` }) });
    limited = r.status === 429;
  }
  assert.ok(limited, 'sign-in is rate limited');
});

test('sweep mcp: shared servers get the caller\'s account id, keep accounts apart, and can be limited to admins', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pravah-mcp-'));
  try {
    const file = path.join(dir, 'mcp.json');
    const demo = path.join(ROOT, 'examples/mcp/demo-server.mjs');
    await fs.writeFile(file, JSON.stringify({ mcpServers: {
      demo: { command: process.execPath, args: [demo] },
      ops: { command: process.execPath, args: [demo], access: 'admins' },
    } }));
    const registry = createTools({ workspaceDir: null });
    const mgr = new McpManager({ registry, configFile: file });
    await mgr.start({ waitMs: 5000 });
    try {
      const ctx = (userId, userRole = 'user') => ({ userId, userRole, permissions: {}, signal: new AbortController().signal });
      await registry.get('mcp__demo__notes_add').run({ note: `alice ${MARK}` }, ctx('usr_alice'));
      assert.match(await registry.get('mcp__demo__notes_list').run({}, ctx('usr_alice')), new RegExp(MARK));
      assert.doesNotMatch(await registry.get('mcp__demo__notes_list').run({}, ctx('usr_bob')), new RegExp(MARK), 'another account does not see the note');
      // access "admins"
      assert.equal(registry.get('mcp__ops__notes_list').adminsOnly, true);
      await assert.rejects(registry.get('mcp__ops__notes_list').run({}, ctx('usr_bob')), /limited to admin accounts/);
      assert.match(await registry.get('mcp__ops__notes_list').run({}, ctx('usr_root', 'admin')), /no notes yet/);
      assert.equal(mgr.status().servers.find((x) => x.name === 'ops').access, 'admins');
    } finally {
      mgr.closeAll();
    }
    await fs.writeFile(file, JSON.stringify({ mcpServers: { bad: { command: 'x', access: 'some' } } }));
    assert.match((await loadMcpConfig(file)).errors.join(), /"access" must be "everyone" or "admins"/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
