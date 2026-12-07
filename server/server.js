// HTTP server for Pravah as a multi-tenant SaaS: landing page, Google sign-in, the editor app,
// a user-scoped REST API, SSE trace streaming, credits (Razorpay) and an audit log.
//
// Every /api route except /api/public/* and the payment webhook needs a signed-in user, and every
// workflow, run and memory access goes through that user's scope (store.forUser), so tenants
// cannot see each other's data. Live runs are checked for ownership before they are returned.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validId } from './store.js';
import { PgStore } from './pgstore.js';
import { openDb } from './db.js';
import { Auth, publicUser, sessionCookie, clearCookie, devLoginEnabled, safeReturnTo } from './auth.js';
import { Audit } from './audit.js';
import { Credits, PACKS, pricing, MIN_START_CREDITS, mcToCredits } from './credits.js';
import { Rag } from './rag.js';
import { Run } from './engine.js';
import { createTools, describeTools } from './tools.js';
import { addRagTools } from './ragtools.js';
import { listModels, providerStatus, modelAvailable } from './providers.js';
import { applySeeds } from './seeds.js';
import { Memory } from './memory.js';
import { RunLog, recoverInterruptedRuns } from './runlog.js';
import { McpManager } from './mcp.js';
import { validateWorkflow, emptyWorkflow } from '../shared/graph.js';
import { checkShape } from '../shared/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const PORT = Number(env.PORT) || 4710;
const HOST = env.HOST || '127.0.0.1';
const PUBLIC_URL = (env.PUBLIC_URL || '').replace(/\/$/, '');
const SECURE_COOKIES = PUBLIC_URL.startsWith('https://');
const TRUST_PROXY = env.PRAVAH_TRUST_PROXY === '1';
const WORKSPACE = path.resolve(env.PRAVAH_WORKSPACE || path.join(ROOT, 'workspace'));
const DATA = path.resolve(env.PRAVAH_DATA || path.join(ROOT, 'data'));
// Caps on runs executing at the same time: overall, and per account. Further starts get HTTP 429.
const MAX_LIVE_RUNS = Math.max(1, Number(env.PRAVAH_MAX_RUNS) || 4);
const MAX_RUNS_PER_USER = Math.max(1, Number(env.PRAVAH_MAX_RUNS_PER_USER) || 2);
const LOG_REQUESTS = env.PRAVAH_LOG !== 'off';

let db, store, auth, audit, credits, rag;
// No default folder: file tools only work inside the run's own account folder (WORKSPACE/<user id>).
const tools = createTools({ workspaceDir: null });
addRagTools(tools);
// MCP servers come only from this file (never from workflow JSON). Their tools join `tools` and are
// shared by every account, so only configure servers that are safe to share (see docs §9.4).
const MCP_CONFIG = path.resolve(env.PRAVAH_MCP_CONFIG || path.join(ROOT, 'mcp.json'));
const mcp = new McpManager({ registry: tools, configFile: MCP_CONFIG });
const runs = new Map(); // id -> Run (live + recent)

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
};

// Third parties the pages may talk to: Razorpay Checkout, Mermaid (docs page), Google avatars.
const CSP = [
  "default-src 'self'", "script-src 'self' https://checkout.razorpay.com https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https://lh3.googleusercontent.com",
  "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com", "frame-src https://api.razorpay.com https://checkout.razorpay.com",
  "font-src 'self' data:", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "object-src 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY', 'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  ...(SECURE_COOKIES ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
};

// ------------------------------------------------------------ helpers
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(JSON.stringify(body));
};
const redirect = (res, to, headers = {}) => { res.writeHead(302, { location: to, 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers }); res.end(); };

function readRaw(req, limit = 2_000_000) {
  // Over the limit: keep reading (and discarding) so the client gets a clean 413 instead of a reset,
  // but give up and drop the connection if it keeps sending far past the limit.
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = Number(req.headers['content-length']) > limit;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) over = true;
      if (!over) chunks.push(c);
      else if (size > limit * 4) { req.destroy(); reject(new HttpError(413, 'Request body too large')); }
    });
    req.on('end', () => (over ? reject(new HttpError(413, 'Request body too large')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}
async function readBody(req, limit) {
  const raw = await readRaw(req, limit);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON body'); }
}

/** Block cross-site requests: another site must not be able to drive this server with your cookie. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
const clientIp = (req) => (TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || '';
const reqInfo = (req) => ({ ip: clientIp(req), userAgent: req.headers['user-agent'] || '' });
const originOf = (req) => PUBLIC_URL || `${TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`;

/** Fixed-window rate limiter (per key). Good enough for one process; use the proxy's limiter at scale. */
function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0 }; hits.set(key, h); }
    if (hits.size > 10_000) for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    if (++h.n > max) throw new HttpError(429, 'Too many requests, slow down a little.');
  };
}
const authLimit = limiter(Number(env.PRAVAH_AUTH_RATE) || 30, 60_000);
const runLimit = limiter(Number(env.PRAVAH_RUN_RATE) || 30, 60_000);
const apiLimit = limiter(Number(env.PRAVAH_API_RATE) || 600, 60_000);

// strict (save and run): wrong types or out-of-range values are refused with every problem listed,
// so bad imported JSON never reaches the store or the engine. /api/validate is lenient and reports
// the same problems as validation errors instead.
function normalizeWorkflow(w, { strict = true } = {}) {
  if (!w || typeof w !== 'object') throw new HttpError(400, 'Workflow body required');
  if (!Array.isArray(w.nodes) || !Array.isArray(w.edges)) throw new HttpError(400, 'Workflow needs nodes[] and edges[]');
  if (w.nodes.length > 200 || w.edges.length > 600) throw new HttpError(400, 'Workflow too large');
  if (strict) {
    const problems = checkShape(w);
    if (problems.length) {
      const list = problems.slice(0, 10).map((p) => p.message).join('; ');
      throw new HttpError(400, `Invalid workflow: ${list}${problems.length > 10 ? ` (and ${problems.length - 10} more)` : ''}`);
    }
  }
  return {
    id: w.id,
    name: String(w.name || 'Untitled workflow').slice(0, 120),
    description: String(w.description || '').slice(0, 1000),
    settings: { memoryScope: 'run', onError: 'stop', maxParallel: 4, ...(w.settings || {}) },
    seedMemory: w.seedMemory && typeof w.seedMemory === 'object' ? w.seedMemory : {},
    nodes: w.nodes,
    edges: w.edges,
  };
}

// ------------------------------------------------------------ run management
const isLive = (r) => r.status === 'running' || r.status === 'pending';

// Persistent memory is written after a run finishes. A run that starts (or a read that arrives)
// in that window waits for the write, so it never sees the previous run's memory as missing.
const memoryWrites = new Map(); // `${userId}/${workflowId}` -> Promise
const memorySettled = (key) => memoryWrites.get(key) || Promise.resolve();
function trackMemoryWrite(key, write) {
  // Registered synchronously when the run settles, before any request can observe its final status.
  const p = memorySettled(key).then(write);
  const settled = p.catch(() => {}).then(() => { if (memoryWrites.get(key) === settled) memoryWrites.delete(key); });
  memoryWrites.set(key, settled);
  return p;
}

async function startRun(user, workflow, input, req) {
  const wf = normalizeWorkflow(workflow);
  const live = [...runs.values()].filter(isLive);
  if (live.length >= MAX_LIVE_RUNS) {
    throw new HttpError(429, `The server is busy (${live.length} runs in progress). Try again in a moment.`);
  }
  const mine = live.filter((r) => r.userId === user.id).length;
  if (mine >= MAX_RUNS_PER_USER) throw new HttpError(429, `You already have ${mine} runs in progress (limit ${MAX_RUNS_PER_USER}). Wait for one to finish or stop one.`);
  const balanceMc = await credits.balanceMc(user.id);
  if (balanceMc < MIN_START_CREDITS * 1000) throw new HttpError(402, `You have ${mcToCredits(balanceMc)} credits left. Buy credits to run workflows.`);

  const scope = store.forUser(user.id);
  const persistent = wf.settings.memoryScope === 'persistent' && validId(wf.id);
  const memKey = `${user.id}/${wf.id}`;
  if (persistent) await memorySettled(memKey);
  const persisted = persistent ? (await scope.read('memory', wf.id)) || {} : {};
  const seeded = new Memory(wf.seedMemory);
  const initialMemory = { ...seeded.toJSON(), ...persisted }; // persisted values win over seeds
  const workspaceDir = path.join(WORKSPACE, user.id);
  await fs.mkdir(workspaceDir, { recursive: true });
  let runId = null;
  const run = new Run({
    workflow: wf, input: String(input ?? ''), tools, workspaceDir, initialMemory, userId: user.id, userRole: user.role,
    meter: (c) => credits.charge(user.id, { runId, ...c }),
    services: { rag: rag.forUser(user.id) },
  });
  runId = run.id;
  runs.set(run.id, run);
  // Evict the oldest *finished* runs from RAM (they are in the database); never evict a live one.
  for (const [id, r] of runs) { if (runs.size <= 200) break; if (!isLive(r)) runs.delete(id); }
  const log = RunLog.attach(store.paths.runs, run); // write-ahead log: survives a crash mid-run
  await audit.log({ userId: user.id, action: 'run.start', targetType: 'run', targetId: run.id, meta: { workflowId: wf.id, workflowName: wf.name }, req: reqInfo(req) });
  run.start()
    .then(async () => {
      try {
        if (persistent && run.status !== 'failed') await trackMemoryWrite(memKey, () => scope.write('memory', wf.id, run.memory.toJSON()));
        await scope.write('runs', run.id, run.toRecord());
        await log.discard(); // only once the final record is safely stored
        await audit.log({ userId: user.id, actor: 'system', action: 'run.end', targetType: 'run', targetId: run.id, meta: { status: run.status, credits: mcToCredits(run.creditsMc), tokens: run.usage.input + run.usage.output } });
      } catch (e) { console.error('persist failed:', e.message); }
    })
    .catch((e) => { console.error('run crashed:', e); run.finish('failed', e.message); });
  return run;
}

/** A run visible to this user: live (owned) or stored in their scope. */
async function ownedLiveRun(user, id) {
  const run = runs.get(id);
  return run && run.userId === user.id ? run : null;
}

// ------------------------------------------------------------ routes
const routes = [];
/** opts.public: no sign-in needed; opts.admin: admins only; opts.raw: handler gets the raw body. */
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, ...opts });
};

// ---- public
route('GET', '/api/public/config', async () => ({
  googleEnabled: auth.googleEnabled, devLogin: devLoginEnabled(), paymentsEnabled: credits.paymentsEnabled,
  packs: PACKS, signupCredits: Number(env.PRAVAH_SIGNUP_CREDITS ?? 50),
  models: listModels().map(({ id, label }) => ({ id, label, price: pricing()[id] || null })),
}), { public: true });

// Razorpay webhook: authenticated by its HMAC signature, not by a session.
route('POST', '/api/billing/webhook', async ({ raw, req }) => credits.webhook(raw, req.headers['x-razorpay-signature']), { public: true, raw: true, crossOrigin: true });

// ---- account
route('GET', '/api/me', async ({ user }) => ({ user: publicUser(user), balance: mcToCredits(await credits.balanceMc(user.id)) }));
route('POST', '/api/auth/logout-all', async ({ user, req, res }) => {
  await auth.destroyAllSessions(user.id);
  await audit.log({ userId: user.id, action: 'auth.logout_all', req: reqInfo(req) });
  res.setHeader('set-cookie', clearCookie({ secure: SECURE_COOKIES }));
  return { ok: true };
});

route('GET', '/api/billing', async ({ user }) => ({
  balance: mcToCredits(await credits.balanceMc(user.id)), packs: PACKS, paymentsEnabled: credits.paymentsEnabled,
  keyId: credits.rzp.keyId || null, ledger: (await credits.ledger(user.id)).map((e) => ({ ...e, credits: mcToCredits(e.deltaMc), balance: mcToCredits(e.balanceMc) })),
  payments: await credits.payments(user.id),
  usage: (await credits.usageSummary(user.id)).map((r) => ({ day: r.day, model: r.model, credits: mcToCredits(r.mc), calls: r.calls })),
}));
route('POST', '/api/billing/orders', async ({ user, body, req }) => credits.createOrder(user, String(body.packId || ''), reqInfo(req)));
route('POST', '/api/billing/confirm', async ({ user, body, req }) => {
  const r = await credits.confirmCheckout(user, { orderId: body.orderId, paymentId: body.paymentId, signature: body.signature }, reqInfo(req));
  return { ok: true, credited: r.credits, balance: mcToCredits(await credits.balanceMc(user.id)) };
});

route('GET', '/api/audit', async ({ user, url }) => audit.list({
  userId: user.role === 'admin' && url.searchParams.get('all') === '1' ? (url.searchParams.get('userId') || undefined) : user.id,
  action: url.searchParams.get('action') || undefined, before: url.searchParams.get('before') || undefined, limit: url.searchParams.get('limit') || 100,
}));

// ---- admin
route('GET', '/api/admin/audit/verify', async () => audit.verify(), { admin: true });
route('GET', '/api/admin/users', async () => db.query(`select id, email, name, role, balance_mc as "balanceMc", disabled, created_at as "createdAt", last_login_at as "lastLoginAt"
  from users order by created_at desc limit 500`), { admin: true });
route('POST', '/api/admin/users/:id/credits', async ({ user, params, body, req }) => {
  const credits0 = Number(body.credits);
  if (!Number.isFinite(credits0) || !credits0 || Math.abs(credits0) > 1_000_000) throw new HttpError(400, 'credits must be a non-zero number');
  const balanceMc = await credits.apply(params.id, Math.round(credits0 * 1000), 'adjust', `admin:${user.id}`, { reason: String(body.reason || '').slice(0, 200) });
  await audit.log({ userId: params.id, actor: 'admin', action: 'credits.adjust', targetType: 'user', targetId: params.id, meta: { credits: credits0, by: user.id, reason: String(body.reason || '').slice(0, 200) }, req: reqInfo(req) });
  return { ok: true, balance: mcToCredits(balanceMc) };
}, { admin: true });
route('POST', '/api/admin/users/:id/disable', async ({ user, params, body, req }) => {
  const disabled = body.disabled !== false;
  if (disabled && params.id === user.id) throw new HttpError(400, 'You cannot disable your own account');
  await db.query('update users set disabled=$2 where id=$1', [params.id, disabled]);
  if (disabled) await auth.destroyAllSessions(params.id);
  await audit.log({ userId: params.id, actor: 'admin', action: disabled ? 'admin.disable_user' : 'admin.enable_user', targetType: 'user', targetId: params.id, meta: { by: user.id }, req: reqInfo(req) });
  return { ok: true };
}, { admin: true });

// ---- editor
route('GET', '/api/meta', async ({ user }) => {
  const m = mcp.status();
  const admin = user.role === 'admin';
  return {
    models: listModels(), providers: providerStatus(), tools: describeTools(tools).filter((t) => admin || !tools.get(t.name)?.adminsOnly), workspace: admin ? WORKSPACE : null,
    // Commands, URLs and stderr of operator MCP servers are for admins only.
    mcp: { ...m, configFile: admin ? m.configFile : null, servers: m.servers.map((s) => (admin ? s : { name: s.name, status: s.status, toolCount: s.toolCount, approval: s.approval, transport: s.transport })) },
    pricing: pricing(),
  };
});
route('GET', '/api/mcp', async () => mcp.status(), { admin: true });
// Re-read mcp.json and reconnect every server (e.g. after editing the file).
route('POST', '/api/mcp/reload', async () => mcp.start({ waitMs: 8000 }), { admin: true });

route('GET', '/api/workflows', async ({ scope }) => {
  const all = await scope.list('workflows');
  return all.map(({ id, name, description, nodes }) => ({ id, name, description, nodeCount: nodes.length }));
});

route('GET', '/api/workflows/:id', async ({ scope, params }) => {
  const wf = await scope.read('workflows', params.id);
  if (!wf) throw new HttpError(404, 'Workflow not found');
  return wf;
});

route('POST', '/api/workflows', async ({ user, scope, body, req }) => {
  const wf = body && body.nodes ? normalizeWorkflow(body) : emptyWorkflow(body?.name);
  if (!validId(wf.id)) wf.id = emptyWorkflow().id;
  if (await scope.read('workflows', wf.id)) wf.id = emptyWorkflow().id; // never overwrite on create
  await scope.write('workflows', wf.id, wf);
  await audit.log({ userId: user.id, action: 'workflow.create', targetType: 'workflow', targetId: wf.id, meta: { name: wf.name }, req: reqInfo(req) });
  return wf;
});

route('PUT', '/api/workflows/:id', async ({ user, scope, params, body, req }) => {
  const wf = normalizeWorkflow(body);
  wf.id = params.id;
  const existed = !!(await scope.read('workflows', params.id));
  await scope.write('workflows', params.id, wf);
  // Autosave is frequent: record updates at most once per workflow per 10 minutes.
  if (!existed || shouldAuditUpdate(user.id, params.id)) {
    await audit.log({ userId: user.id, action: existed ? 'workflow.update' : 'workflow.create', targetType: 'workflow', targetId: wf.id, meta: { name: wf.name, nodes: wf.nodes.length }, req: reqInfo(req) });
  }
  return { ok: true };
});
const lastUpdateAudit = new Map();
function shouldAuditUpdate(userId, wfId) {
  const k = `${userId}/${wfId}`;
  const now = Date.now();
  if (now - (lastUpdateAudit.get(k) || 0) < 600_000) return false;
  lastUpdateAudit.set(k, now);
  if (lastUpdateAudit.size > 50_000) lastUpdateAudit.clear();
  return true;
}

route('DELETE', '/api/workflows/:id', async ({ user, scope, params, req }) => {
  await scope.remove('workflows', params.id);
  await scope.remove('memory', params.id);
  await audit.log({ userId: user.id, action: 'workflow.delete', targetType: 'workflow', targetId: params.id, req: reqInfo(req) });
  return { ok: true };
});

route('POST', '/api/validate', async ({ body }) => validateWorkflow(normalizeWorkflow(body, { strict: false }), { modelAvailable, toolAvailable: (n) => tools.has(n) }));

route('GET', '/api/workflows/:id/memory', async ({ user, scope, params }) => { await memorySettled(`${user.id}/${params.id}`); return (await scope.read('memory', params.id)) || {}; });
route('DELETE', '/api/workflows/:id/memory', async ({ user, scope, params, req }) => {
  await memorySettled(`${user.id}/${params.id}`);
  await scope.remove('memory', params.id);
  await audit.log({ userId: user.id, action: 'workflow.memory_clear', targetType: 'workflow', targetId: params.id, req: reqInfo(req) });
  return { ok: true };
});

route('POST', '/api/runs', async ({ user, scope, body, req }) => {
  runLimit(user.id);
  let wf = body.workflow;
  if (!wf && body.workflowId) wf = await scope.read('workflows', String(body.workflowId));
  if (!wf) throw new HttpError(400, 'Provide workflow or workflowId');
  const run = await startRun(user, wf, body.input, req);
  return { runId: run.id };
});

route('GET', '/api/runs', async ({ user, scope }) => {
  const live = [...runs.values()].filter((r) => r.userId === user.id).map((r) => r.summary());
  const liveIds = new Set(live.map((r) => r.id));
  const stored = (await scope.runSummaries(40)).filter((r) => !liveIds.has(r.id));
  return [...live, ...stored].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, 50);
});

route('GET', '/api/runs/:id', async ({ user, scope, params }) => {
  const run = await ownedLiveRun(user, params.id);
  if (run) return run.toRecord();
  const rec = await scope.read('runs', params.id);
  if (!rec) throw new HttpError(404, 'Run not found');
  return rec;
});

route('POST', '/api/runs/:id/cancel', async ({ user, params, req }) => {
  const run = await ownedLiveRun(user, params.id);
  if (!run) throw new HttpError(404, 'Run not active');
  run.cancel();
  await audit.log({ userId: user.id, action: 'run.cancel', targetType: 'run', targetId: run.id, req: reqInfo(req) });
  return { ok: true };
});

route('POST', '/api/runs/:id/approvals/:approvalId', async ({ user, params, body, req }) => {
  const run = await ownedLiveRun(user, params.id);
  if (!run) throw new HttpError(404, 'Run not active');
  const pending = run.pendingApprovals().find((a) => a.approvalId === params.approvalId);
  if (!run.resolveApproval(params.approvalId, !!body.approve)) throw new HttpError(404, 'Approval not pending');
  await audit.log({ userId: user.id, action: 'approval.decide', targetType: 'run', targetId: run.id, meta: { tool: pending?.tool, approved: !!body.approve }, req: reqInfo(req) });
  return { ok: true };
});

// ---- knowledge (RAG)
route('GET', '/api/rag/collections', async ({ user }) => rag.forUser(user.id).collections());
route('POST', '/api/rag/collections', async ({ user, body, req }) => {
  const c = await rag.forUser(user.id).createCollection({ name: body.name, description: body.description });
  await audit.log({ userId: user.id, action: 'collection.create', targetType: 'collection', targetId: c.id, meta: { name: c.name }, req: reqInfo(req) });
  return c;
});
route('DELETE', '/api/rag/collections/:id', async ({ user, params, req }) => {
  await rag.forUser(user.id).deleteCollection(params.id);
  await audit.log({ userId: user.id, action: 'collection.delete', targetType: 'collection', targetId: params.id, req: reqInfo(req) });
  return { ok: true };
});
route('GET', '/api/rag/collections/:id/documents', async ({ user, params }) => rag.forUser(user.id).documents(params.id));
route('POST', '/api/rag/collections/:id/documents', async ({ user, params, body, req }) => {
  const balanceMc = await credits.balanceMc(user.id);
  if (balanceMc <= 0) throw new HttpError(402, 'You are out of credits. Buy credits to add documents.');
  const doc = await rag.forUser(user.id).addDocument(params.id, { title: body.title, text: body.text, source: body.source, mime: body.mime },
    { charge: (c) => credits.charge(user.id, { runId: `doc:${params.id}`, ...c }) });
  await audit.log({ userId: user.id, action: 'document.upload', targetType: 'document', targetId: doc.id, meta: { collection: params.id, title: doc.title, chunks: doc.chunkCount, chars: doc.chars }, req: reqInfo(req) });
  return doc;
}, { bodyLimit: 6_000_000 });
route('DELETE', '/api/rag/documents/:id', async ({ user, params, req }) => {
  await rag.forUser(user.id).deleteDocument(params.id);
  await audit.log({ userId: user.id, action: 'document.delete', targetType: 'document', targetId: params.id, req: reqInfo(req) });
  return { ok: true };
});
route('POST', '/api/rag/search', async ({ user, body }) => {
  const balanceMc = await credits.balanceMc(user.id);
  if (balanceMc <= 0) throw new HttpError(402, 'You are out of credits.');
  return rag.forUser(user.id).search(String(body.query || ''), {
    collections: Array.isArray(body.collections) ? body.collections.map(String) : undefined, k: Number(body.k) || 6,
    charge: (c) => credits.charge(user.id, { runId: 'search', ...c }),
  });
});

// SSE stream of trace events: replays history, then streams live. Ends with `event: end`.
async function streamEvents(req, res, user, id) {
  const run = await ownedLiveRun(user, id);
  const sseHeaders = { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' };
  if (!run) {
    // finished run: replay everything and close
    const rec = await store.forUser(user.id).read('runs', id);
    if (!rec) return json(res, 404, { error: 'Run not found' });
    res.writeHead(200, sseHeaders);
    for (const ev of rec.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.write('event: end\ndata: {}\n\n');
    return res.end();
  }
  res.writeHead(200, sseHeaders);
  const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  const sent = new Set();
  const push = (ev) => { if (!sent.has(ev.seq)) { sent.add(ev.seq); send(ev); } };
  const unsub = run.subscribe((ev) => {
    push(ev);
    if (ev.type === 'run.end') { res.write('event: end\ndata: {}\n\n'); res.end(); }
  });
  for (const ev of run.events) push(ev);
  if (run.status !== 'running' && run.status !== 'pending') { res.write('event: end\ndata: {}\n\n'); res.end(); }
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(ping); unsub(); });
}

// ------------------------------------------------------------ pages and sign-in
const PAGES = { '/': 'landing.html', '/login': 'login.html', '/app': 'index.html', '/account': 'account.html', '/knowledge': 'knowledge.html' };
const PRIVATE_PAGES = new Set(['/app', '/account', '/knowledge']);

async function handlePages(req, res, url, user) {
  const p = url.pathname;
  if (p === '/auth/google' && req.method === 'GET') {
    authLimit(clientIp(req));
    return redirect(res, await auth.googleStart({ origin: originOf(req), returnTo: url.searchParams.get('returnTo') }));
  }
  if (p === '/auth/google/callback' && req.method === 'GET') {
    authLimit(clientIp(req));
    if (url.searchParams.get('error')) return redirect(res, `/login?error=${encodeURIComponent(url.searchParams.get('error'))}`);
    try {
      const { user: u, returnTo } = await auth.googleCallback({ origin: originOf(req), code: url.searchParams.get('code'), state: url.searchParams.get('state') });
      return await finishLogin(req, res, u, returnTo, 'google');
    } catch (e) {
      return redirect(res, `/login?error=${encodeURIComponent(e.message)}`);
    }
  }
  if (p === '/auth/dev-login' && req.method === 'POST') {
    if (!devLoginEnabled()) throw new HttpError(404, 'Not found');
    if (!sameOrigin(req)) throw new HttpError(403, 'Cross-origin request blocked');
    authLimit(clientIp(req));
    const body = await readBody(req, 10_000);
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email');
    const u = await auth.upsertUser({ email, name: String(body.name || email.split('@')[0]).slice(0, 80) });
    return finishLogin(req, res, u, safeReturnTo(body.returnTo), 'dev', true);
  }
  if (p === '/auth/logout' && req.method === 'POST') {
    if (!sameOrigin(req)) throw new HttpError(403, 'Cross-origin request blocked');
    if (user) await audit.log({ userId: user.id, action: 'auth.logout', req: reqInfo(req) });
    await auth.destroySession(req);
    return json(res, 200, { ok: true }, { 'set-cookie': clearCookie({ secure: SECURE_COOKIES }) });
  }
  if (PAGES[p] && req.method === 'GET') {
    if (PRIVATE_PAGES.has(p) && !user) return redirect(res, `/login?returnTo=${encodeURIComponent(p + url.search)}`);
    if (p === '/login' && user) return redirect(res, safeReturnTo(url.searchParams.get('returnTo')));
    return serveFile(res, path.join(ROOT, 'public', PAGES[p]));
  }
  return false;
}

async function finishLogin(req, res, u, returnTo, method, asJson = false) {
  const token = await auth.createSession(u, reqInfo(req));
  await audit.log({ userId: u.id, action: 'auth.login', meta: { method, newAccount: !!u.created }, req: reqInfo(req) });
  if (u.created) {
    await audit.log({ userId: u.id, actor: 'system', action: 'credits.grant', meta: { credits: Number(env.PRAVAH_SIGNUP_CREDITS ?? 50), reason: 'signup' } });
    await applySeeds(store.forUser(u.id));
  }
  const cookie = sessionCookie(token, { secure: SECURE_COOKIES });
  if (asJson) return json(res, 200, { ok: true, returnTo }, { 'set-cookie': cookie });
  return redirect(res, returnTo, { 'set-cookie': cookie });
}

// ------------------------------------------------------------ static files
async function serveFile(res, file, status = 200) {
  try {
    const data = await fs.readFile(file);
    res.writeHead(status, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache', ...SECURITY_HEADERS });
    res.end(data);
  } catch {
    json(res, 404, { error: 'Not found' });
  }
}

async function serveStatic(req, res, pathname) {
  let base = path.join(ROOT, 'public');
  let rel = pathname;
  if (rel.startsWith('/shared/')) { base = path.join(ROOT, 'shared'); rel = rel.slice('/shared'.length); }
  else if (rel.startsWith('/docs/')) { base = path.join(ROOT, 'docs'); rel = rel.slice('/docs'.length); }
  // Page files by name go through their routes, so private pages keep their sign-in gate.
  const pageAlias = { '/index.html': '/app', '/account.html': '/account', '/knowledge.html': '/knowledge', '/login.html': '/login', '/landing.html': '/' };
  if (base === path.join(ROOT, 'public') && pageAlias[rel]) return redirect(res, pageAlias[rel]);
  const file = path.resolve(base, '.' + rel);
  if (file !== base && !file.startsWith(base + path.sep)) return json(res, 403, { error: 'Forbidden' });
  return serveFile(res, file);
}

const decode = (s) => { try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'Malformed URL'); } };

// ------------------------------------------------------------ server
const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const rid = crypto.randomBytes(6).toString('hex');
  res.setHeader('x-request-id', rid);
  const url = new URL(req.url, 'http://local');
  let user = null;
  try {
    user = await auth.userFromRequest(req);
    const page = await handlePages(req, res, url, user);
    if (page !== false) return;
    if (!url.pathname.startsWith('/api/')) return await serveStatic(req, res, decode(url.pathname));

    const sse = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname);
    if (sse && req.method === 'GET') {
      if (!user) throw new HttpError(401, 'Sign in required');
      return await streamEvents(req, res, user, sse[1]);
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      if (req.method !== 'GET' && !r.crossOrigin && !sameOrigin(req)) throw new HttpError(403, 'Cross-origin request blocked');
      if (!r.public && !user) throw new HttpError(401, 'Sign in required');
      if (r.admin && user.role !== 'admin') throw new HttpError(403, 'Admins only');
      apiLimit(user?.id || clientIp(req));
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decode(m[i + 1])]));
      let body = {};
      let raw = null;
      if (['POST', 'PUT'].includes(req.method)) {
        if (r.raw) raw = await readRaw(req, 1_000_000);
        else body = await readBody(req, r.bodyLimit);
      }
      const scope = user ? store.forUser(user.id) : null;
      return json(res, 200, await r.handler({ req, res, params, body, raw, url, user, scope }));
    }
    throw new HttpError(404, 'No such endpoint');
  } catch (e) {
    if (!(e instanceof HttpError) && !e.status) console.error(JSON.stringify({ level: 'error', rid, msg: e.message, stack: e.stack?.split('\n').slice(0, 4).join(' | ') }));
    if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong on our side. Please try again.' });
    else res.end();
  } finally {
    if (LOG_REQUESTS && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/'))) {
      const line = () => console.log(JSON.stringify({ t: new Date().toISOString(), level: 'info', rid, method: req.method, path: url.pathname, status: res.statusCode, ms: Date.now() - t0, user: user?.id || null }));
      if (res.writableFinished) line(); else res.once('finish', line);
    }
  }
});

async function main() {
  await fs.mkdir(WORKSPACE, { recursive: true });
  db = await openDb({ dataDir: env.PRAVAH_DB === 'memory' ? 'memory' : path.join(DATA, 'pg') });
  const walDir = path.join(DATA, 'wal');
  await fs.mkdir(walDir, { recursive: true });
  store = new PgStore(db, { walDir });
  audit = new Audit(db);
  auth = new Auth({ db, audit, publicUrl: PUBLIC_URL });
  credits = new Credits({ db, audit });
  rag = new Rag({ db });
  const recovered = await recoverInterruptedRuns(store);
  if (recovered.length) console.log(`Recovered ${recovered.length} interrupted run(s) from the write-ahead log`);
  const ms = await mcp.start();
  for (const e of ms.errors) console.log(`  MCP config: ${e}`);
  for (const s of ms.servers) console.log(`  MCP ${s.name.padEnd(12)}:  ${s.status}${s.status === 'ready' ? ` (${s.toolCount} tools)` : s.error ? ` — ${s.error}` : ''}`);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { mcp.closeAll(); await db.close().catch(() => {}); process.exit(0); });
  server.listen(PORT, HOST, () => {
    console.log(`\n  Agentic Pravah  →  http://${HOST}:${PORT}`);
    console.log(`  Database        :  ${db.kind === 'pg' ? 'Postgres (DATABASE_URL)' : env.PRAVAH_DB === 'memory' ? 'PGlite in memory' : `PGlite in ${path.join(DATA, 'pg')}`}`);
    console.log(`  Google sign-in  :  ${auth.googleEnabled ? 'configured' : 'not configured'}${devLoginEnabled() ? ' · dev login ON' : ''}`);
    console.log(`  Payments        :  ${credits.paymentsEnabled ? 'Razorpay configured' : 'not configured'}`);
    console.log(`  Embeddings      :  ${rag.embedder.label}`);
    console.log(`  Anthropic key   :  ${env.ANTHROPIC_API_KEY ? 'set' : 'not set (Simulator model only)'}\n`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
export { server, main };
