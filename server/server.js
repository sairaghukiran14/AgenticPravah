// HTTP server: static UI, REST API and SSE trace streaming. No dependencies.
// Binds to 127.0.0.1 only — this is a local developer tool that can run tools on your machine.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, validId } from './store.js';
import { Run } from './engine.js';
import { createTools, describeTools } from './tools.js';
import { listModels, providerStatus, modelAvailable } from './providers.js';
import { applySeeds } from './seeds.js';
import { Memory } from './memory.js';
import { RunLog, recoverInterruptedRuns } from './runlog.js';
import { McpManager } from './mcp.js';
import { validateWorkflow, emptyWorkflow } from '../shared/graph.js';
import { checkShape } from '../shared/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 4710;
const HOST = '127.0.0.1';
const WORKSPACE = path.resolve(process.env.PRAVAH_WORKSPACE || path.join(ROOT, 'workspace'));
const DATA = path.resolve(process.env.PRAVAH_DATA || path.join(ROOT, 'data'));
// Cap on runs executing at the same time (all workflows). Further starts get HTTP 429.
const MAX_LIVE_RUNS = Math.max(1, Number(process.env.PRAVAH_MAX_RUNS) || 4);

const store = new Store(DATA);
const tools = createTools({ workspaceDir: WORKSPACE });
// MCP servers come only from this file (never from workflow JSON). Their tools join `tools`.
const MCP_CONFIG = path.resolve(process.env.PRAVAH_MCP_CONFIG || path.join(ROOT, 'mcp.json'));
const mcp = new McpManager({ registry: tools, configFile: MCP_CONFIG });
const runs = new Map(); // id -> Run (live + recent)

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

// ------------------------------------------------------------ helpers
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function readBody(req, limit = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Invalid JSON body'); }
}

/** Block cross-site requests: a web page you visit must not be able to drive this local server. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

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
const memoryWrites = new Map(); // workflowId -> Promise
const memorySettled = (id) => memoryWrites.get(id) || Promise.resolve();
function trackMemoryWrite(id, write) {
  // Registered synchronously when the run settles, before any request can observe its final status.
  const p = memorySettled(id).then(write);
  const settled = p.catch(() => {}).then(() => { if (memoryWrites.get(id) === settled) memoryWrites.delete(id); });
  memoryWrites.set(id, settled);
  return p;
}

async function startRun(workflow, input) {
  const wf = normalizeWorkflow(workflow);
  const live = [...runs.values()].filter(isLive).length;
  if (live >= MAX_LIVE_RUNS) {
    throw new HttpError(429, `${live} runs are already in progress (limit ${MAX_LIVE_RUNS}). Wait for one to finish or stop one. Change the limit with PRAVAH_MAX_RUNS.`);
  }
  const persistent = wf.settings.memoryScope === 'persistent' && validId(wf.id);
  if (persistent) await memorySettled(wf.id);
  const persisted = persistent ? (await store.read('memory', wf.id)) || {} : {};
  const seeded = new Memory(wf.seedMemory);
  const initialMemory = { ...seeded.toJSON(), ...persisted }; // persisted values win over seeds
  const run = new Run({ workflow: wf, input: String(input ?? ''), tools, workspaceDir: WORKSPACE, initialMemory });
  runs.set(run.id, run);
  // Evict the oldest *finished* runs from RAM (they are on disk); never evict a live one.
  for (const [id, r] of runs) { if (runs.size <= 100) break; if (!isLive(r)) runs.delete(id); }
  const log = RunLog.attach(store.paths.runs, run); // write-ahead log: survives a crash mid-run
  run.start()
    .then(async () => {
      try {
        if (persistent && run.status !== 'failed') await trackMemoryWrite(wf.id, () => store.write('memory', wf.id, run.memory.toJSON()));
        await store.write('runs', run.id, run.toRecord());
        await log.discard(); // only once the final record is safely on disk
      } catch (e) { console.error('persist failed:', e.message); }
    })
    .catch((e) => { console.error('run crashed:', e); run.finish('failed', e.message); });
  return run;
}

async function getRun(id) {
  if (runs.has(id)) return runs.get(id);
  return null;
}

// ------------------------------------------------------------ routes
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/meta', async () => ({
  models: listModels(),
  providers: providerStatus(),
  tools: describeTools(tools),
  workspace: WORKSPACE,
  mcp: mcp.status(),
}));

route('GET', '/api/mcp', async () => mcp.status());
// Re-read mcp.json and reconnect every server (e.g. after editing the file).
route('POST', '/api/mcp/reload', async () => mcp.start({ waitMs: 8000 }));

route('GET', '/api/workflows', async () => {
  const all = await store.list('workflows');
  return all.map(({ id, name, description, nodes }) => ({ id, name, description, nodeCount: nodes.length }));
});

route('GET', '/api/workflows/:id', async ({ params }) => {
  const wf = await store.read('workflows', params.id);
  if (!wf) throw new HttpError(404, 'Workflow not found');
  return wf;
});

route('POST', '/api/workflows', async ({ body }) => {
  const wf = body && body.nodes ? normalizeWorkflow(body) : emptyWorkflow(body?.name);
  if (!validId(wf.id)) wf.id = emptyWorkflow().id;
  if (await store.read('workflows', wf.id)) wf.id = emptyWorkflow().id; // never overwrite on create
  await store.write('workflows', wf.id, wf);
  return wf;
});

route('PUT', '/api/workflows/:id', async ({ params, body }) => {
  const wf = normalizeWorkflow(body);
  wf.id = params.id;
  await store.write('workflows', params.id, wf);
  return { ok: true };
});

route('DELETE', '/api/workflows/:id', async ({ params }) => {
  await store.remove('workflows', params.id);
  await store.remove('memory', params.id);
  return { ok: true };
});

route('POST', '/api/validate', async ({ body }) => validateWorkflow(normalizeWorkflow(body, { strict: false }), { modelAvailable, toolAvailable: (n) => tools.has(n) }));

route('GET', '/api/workflows/:id/memory', async ({ params }) => { await memorySettled(params.id); return (await store.read('memory', params.id)) || {}; });
route('DELETE', '/api/workflows/:id/memory', async ({ params }) => { await memorySettled(params.id); await store.remove('memory', params.id); return { ok: true }; });

route('POST', '/api/runs', async ({ body }) => {
  let wf = body.workflow;
  if (!wf && body.workflowId) wf = await store.read('workflows', body.workflowId);
  if (!wf) throw new HttpError(400, 'Provide workflow or workflowId');
  const run = await startRun(wf, body.input);
  return { runId: run.id };
});

route('GET', '/api/runs', async () => {
  const live = [...runs.values()].map((r) => r.summary());
  const liveIds = new Set(live.map((r) => r.id));
  const disk = (await store.list('runs', { limit: 40 }))
    .filter((r) => !liveIds.has(r.id))
    .map(({ events, workflow, nodeStates, memory, outputs, ...rest }) => ({ ...rest, finalOutput: (rest.finalOutput || '').slice(0, 200), nodeCount: workflow?.nodes?.length }));
  return [...live, ...disk].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, 50);
});

route('GET', '/api/runs/:id', async ({ params }) => {
  const run = await getRun(params.id);
  if (run) return run.toRecord();
  const rec = await store.read('runs', params.id);
  if (!rec) throw new HttpError(404, 'Run not found');
  return rec;
});

route('POST', '/api/runs/:id/cancel', async ({ params }) => {
  const run = await getRun(params.id);
  if (!run) throw new HttpError(404, 'Run not active');
  run.cancel();
  return { ok: true };
});

route('POST', '/api/runs/:id/approvals/:approvalId', async ({ params, body }) => {
  const run = await getRun(params.id);
  if (!run) throw new HttpError(404, 'Run not active');
  if (!run.resolveApproval(params.approvalId, !!body.approve)) throw new HttpError(404, 'Approval not pending');
  return { ok: true };
});

// SSE stream of trace events: replays history, then streams live. Ends with `event: end`.
async function streamEvents(req, res, id) {
  const run = await getRun(id);
  if (!run) {
    // finished run from disk: replay everything and close
    const rec = await store.read('runs', id);
    if (!rec) return json(res, 404, { error: 'Run not found' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    for (const ev of rec.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.write('event: end\ndata: {}\n\n');
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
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

// ------------------------------------------------------------ static files
async function serveStatic(req, res, pathname) {
  let base = path.join(ROOT, 'public');
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.startsWith('/shared/')) { base = path.join(ROOT, 'shared'); rel = rel.slice('/shared'.length); }
  else if (rel.startsWith('/docs/')) { base = path.join(ROOT, 'docs'); rel = rel.slice('/docs'.length); }
  const file = path.resolve(base, '.' + rel);
  if (file !== base && !file.startsWith(base + path.sep)) return json(res, 403, { error: 'Forbidden' });
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch {
    json(res, 404, { error: 'Not found' });
  }
}

// ------------------------------------------------------------ server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (!url.pathname.startsWith('/api/')) return await serveStatic(req, res, decodeURIComponent(url.pathname));
    if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'Cross-origin request blocked');
    const sse = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname);
    if (sse && req.method === 'GET') return await streamEvents(req, res, sse[1]);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {};
      return json(res, 200, await r.handler({ req, params, body, url }));
    }
    throw new HttpError(404, 'No such endpoint');
  } catch (e) {
    if (!(e instanceof HttpError) && !e.status) console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { error: e.message });
    else res.end();
  }
});

async function main() {
  await store.init();
  await fs.mkdir(WORKSPACE, { recursive: true });
  const recovered = await recoverInterruptedRuns(store);
  if (recovered.length) console.log(`Recovered ${recovered.length} interrupted run(s) from the write-ahead log`);
  const ms = await mcp.start();
  for (const e of ms.errors) console.log(`  MCP config: ${e}`);
  for (const s of ms.servers) console.log(`  MCP ${s.name.padEnd(12)}:  ${s.status}${s.status === 'ready' ? ` (${s.toolCount} tools)` : s.error ? ` — ${s.error}` : ''}`);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { mcp.closeAll(); process.exit(0); });
  const added = await applySeeds(store);
  if (added.length) console.log(`Added ${added.length} example workflow(s): ${added.join(', ')}`);
  server.listen(PORT, HOST, () => {
    console.log(`\n  Agentic Pravah  →  http://${HOST}:${PORT}`);
    console.log(`  Anthropic key   :  ${process.env.ANTHROPIC_API_KEY ? 'set' : 'not set (Simulator model only)'}`);
    console.log(`  Workspace       :  ${WORKSPACE}\n`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
export { server, main };
