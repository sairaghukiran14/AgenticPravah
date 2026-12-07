// Advanced RAG: structure-aware chunking, hybrid retrieval (pgvector + full-text, fused with RRF and
// reranked), per-account isolation, the Voyage AI client against a local fake, and agents using the
// knowledge base inside a real run (both auto-retrieval and the knowledge_search tool).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { Rag, chunkText, normalizeText, localEmbedder, voyageEmbedder, formatSources, DIMS } from '../server/rag.js';
import { startServer, stopServer, signIn } from './helpers.js';

const DOCS = {
  refunds: `# Refund policy

## Eligibility
Customers can request a full refund within 30 days of purchase. Refunds are issued to the original payment method.

## Exceptions
Credits that were already spent on model usage are not refundable. Promotional credits have no cash value.`,
  shipping: `# Shipping

Orders ship from the Bengaluru warehouse within two business days. International delivery takes 7 to 12 days.
Tracking numbers are emailed once the courier collects the parcel.`,
  security: `# Security overview

All data is encrypted at rest with AES-256 and in transit with TLS 1.3. Sessions are stored only as SHA-256 hashes.
The audit log is hash-chained so tampering is detectable.`,
};

test('rag chunking: headings become a path, long sections split under the limit with small overlap', () => {
  const chunks = chunkText(DOCS.refunds);
  assert.deepEqual(chunks.map((c) => c.heading), ['Refund policy › Eligibility', 'Refund policy › Exceptions']);
  assert.match(chunks[0].content, /30 days/);

  const para = (i) => `Paragraph ${i}. ${'The quick brown fox jumps over the lazy dog. '.repeat(6)}`;
  const long = `# Guide\n\n## Part\n\n${Array.from({ length: 30 }, (_, i) => para(i)).join('\n\n')}`;
  const parts = chunkText(long, { maxTokens: 200 });
  assert.ok(parts.length > 4, `split into ${parts.length} chunks`);
  for (const p of parts) {
    assert.equal(p.heading, 'Guide › Part');
    assert.ok(p.tokens <= 260, `chunk of ${p.tokens} tokens stays near the limit`);
  }
  // every paragraph survives chunking
  for (let i = 0; i < 30; i++) assert.ok(parts.some((p) => p.content.includes(`Paragraph ${i}.`)), `paragraph ${i} kept`);

  // a single giant sentence is hard-split rather than dropped
  const giant = chunkText('x'.repeat(5000), { maxTokens: 100 });
  assert.equal(giant.map((c) => c.content).join(''), 'x'.repeat(5000));
});

test('rag normalizeText: HTML is reduced to readable text without scripts or styles', () => {
  const t = normalizeText('<html><head><style>p{color:red}</style><script>alert(1)</script></head><body><h1>Title</h1><p>Hello &amp; welcome</p></body></html>', 'text/html');
  assert.match(t, /Title/);
  assert.match(t, /Hello & welcome/);
  assert.doesNotMatch(t, /alert|color:red|<p>/);
});

test('rag local embedder: deterministic, normalised, and similar texts score higher', async () => {
  const e = localEmbedder();
  const { vectors } = await e.embed(['refund within 30 days', 'refunds are possible within thirty days', 'warehouse shipping courier'], 'document');
  assert.equal(vectors[0].length, DIMS);
  const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
  assert.ok(Math.abs(dot(vectors[0], vectors[0]) - 1) < 1e-6, 'unit length');
  assert.ok(dot(vectors[0], vectors[1]) > dot(vectors[0], vectors[2]), 'related text is closer');
  const again = await e.embed(['refund within 30 days'], 'query');
  assert.deepEqual(again.vectors[0], vectors[0]);
});

test('rag store: hybrid search finds the right passage, cites it, isolates accounts and rejects duplicates', async () => {
  const db = await openDb({ dataDir: 'memory' });
  try {
    await db.query(`insert into users(id, email) values ('ua', 'a@example.com'), ('ub', 'b@example.com')`);
    // the local embedder is free (0 tokens); report usage like Voyage does so charging is exercised
    const base = localEmbedder();
    const embedder = { ...base, embed: async (texts, type) => ({ ...(await base.embed(texts, type)), tokens: texts.join(' ').length }) };
    const rag = new Rag({ db, embedder });
    const A = rag.forUser('ua');
    const B = rag.forUser('ub');
    const policies = await A.createCollection({ name: 'policies' });
    const ops = await A.createCollection({ name: 'ops' });
    const charges = [];
    const charge = async (c) => { charges.push(c); return { mc: 1, exhausted: false }; };
    await A.addDocument(policies.id, { title: 'Refund policy', text: DOCS.refunds, source: 'refunds.md', mime: 'text/markdown' }, { charge });
    await A.addDocument(policies.id, { title: 'Security', text: DOCS.security, source: 'security.md', mime: 'text/markdown' }, { charge });
    const ship = await A.addDocument(ops.id, { title: 'Shipping', text: DOCS.shipping, source: 'shipping.md', mime: 'text/markdown' }, { charge });
    assert.ok(charges.length >= 3 && charges.every((c) => c.model === 'voyage-embed' && c.usage.input > 0), 'embedding usage is charged');

    // keyword-heavy query and a paraphrase both land on the refund section
    const r1 = await A.search('How many days do I have to get a refund?', { k: 3 });
    assert.equal(r1.sources[0].title, 'Refund policy');
    assert.equal(r1.sources[0].ref, 'S1');
    assert.match(r1.sources[0].text, /30 days/);
    const r2 = await A.search('is the data encrypted', { k: 3 });
    assert.equal(r2.sources[0].title, 'Security');
    assert.match(formatSources(r2), /\[S1\] Security/);

    // collection filter by name or id; "*" means all
    const onlyOps = await A.search('refund days', { collections: ['ops'] });
    assert.ok(onlyOps.sources.every((s) => s.collectionId === ops.id));
    assert.ok((await A.search('courier tracking', { collections: ['*'] })).sources.some((s) => s.documentId === ship.id));

    // same content twice → 409; non-text → 415
    await assert.rejects(A.addDocument(ops.id, { title: 'Again', text: DOCS.shipping, mime: 'text/markdown' }, { charge }), (e) => e.status === 409);
    await assert.rejects(A.addDocument(ops.id, { title: 'Bin', text: 'x', mime: 'application/pdf' }, { charge }), (e) => e.status === 415);

    // account B sees nothing of A's
    assert.deepEqual(await B.collections(), []);
    await assert.rejects(B.documents(policies.id), (e) => e.status === 404);
    assert.equal((await B.search('refund', { collections: [policies.id] })).sources.length, 0);
    assert.equal((await B.search('refund')).sources.length, 0);
    await assert.rejects(B.deleteDocument(ship.id), (e) => e.status === 404);
    await assert.rejects(B.addDocument(policies.id, { title: 'x', text: 'sneaky', mime: 'text/plain' }, { charge }), (e) => e.status === 404);

    // deleting removes the chunks from search
    await A.deleteDocument(ship.id);
    assert.ok(!(await A.search('courier tracking parcel')).sources.some((s) => s.documentId === ship.id));
    const n = await db.one('select count(*)::int n from rag_chunks where document_id=$1', [ship.id]);
    assert.equal(n.n, 0);
  } finally {
    await db.close();
  }
});

test('rag voyage client: sends input_type and dimensions, reranks, and retries on 429', async () => {
  const seen = [];
  let failOnce = true;
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const j = JSON.parse(body);
    seen.push({ url: req.url, auth: req.headers.authorization, body: j });
    if (req.url === '/v1/embeddings' && failOnce) { failOnce = false; res.writeHead(429); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/embeddings') {
      return res.end(JSON.stringify({ data: j.input.map((_, i) => ({ index: i, embedding: Array.from({ length: DIMS }, (_, d) => (d === i ? 1 : 0)) })), usage: { total_tokens: 7 * j.input.length } }));
    }
    // rerank: reverse the given order
    res.end(JSON.stringify({ data: j.documents.map((_, i) => ({ index: j.documents.length - 1 - i, relevance_score: 1 - i / 10 })), usage: { total_tokens: 11 } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const v = voyageEmbedder({ apiKey: 'vk', baseUrl: `http://127.0.0.1:${srv.address().port}` });
    const e = await v.embed(['a', 'b'], 'document');
    assert.equal(e.vectors.length, 2);
    assert.equal(e.tokens, 14);
    const emb = seen.filter((s) => s.url === '/v1/embeddings');
    assert.equal(emb.length, 2, 'retried once after 429');
    assert.equal(emb[1].auth, 'Bearer vk');
    assert.deepEqual({ ...emb[1].body, input: undefined }, { input: undefined, model: 'voyage-4', input_type: 'document', output_dimension: DIMS });
    const rr = await v.rerank('q', ['x', 'y', 'z'], 3);
    assert.deepEqual(rr.results.map((r) => r.index), [2, 1, 0]);
    assert.equal(seen.at(-1).body.model, 'rerank-2.5');
  } finally {
    srv.close();
  }
});

// ------------------------------------------------------------------ through the server
let tmp, srv;
after(async () => { if (srv) await stopServer(srv.proc); if (tmp) await fs.rm(tmp, { recursive: true, force: true }); });

const wf = (id, agent) => ({
  id, name: id, settings: { memoryScope: 'run', onError: 'stop', maxParallel: 2 }, seedMemory: {},
  nodes: [
    { id: 'in', type: 'input', name: 'In', x: 0, y: 0, config: {} },
    { id: 'a', type: 'agent', name: 'Support', x: 0, y: 0, config: { model: 'mock/simulator', systemPrompt: 'You are a support agent.', prompt: '{{inputs}}', tools: [], permissions: { maxToolCalls: 3 }, memory: { reads: '', writeKey: '', writeMode: 'replace' }, ...agent } },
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

test('rag in runs: upload over HTTP, then agents retrieve automatically or via knowledge_search and cite sources', async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pravah-rag-'));
  srv = await startServer(path.join(tmp, 'data'));
  const { api } = await signIn(srv.base, 'kb@example.com');
  const other = await signIn(srv.base, 'other@example.com');

  const col = (await api('POST', '/api/rag/collections', { name: 'policies' })).body;
  assert.ok(col.id);
  const up = await api('POST', `/api/rag/collections/${col.id}/documents`, { title: 'Refund policy', text: DOCS.refunds, source: 'refunds.md', mime: 'text/markdown' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.ok(up.body.chunkCount >= 2);
  assert.equal((await api('POST', `/api/rag/collections/${col.id}/documents`, { title: 'Dup', text: DOCS.refunds, mime: 'text/markdown' })).status, 409);
  assert.equal((await other.api('GET', `/api/rag/collections/${col.id}/documents`)).status, 404, 'other accounts cannot list it');
  assert.equal((await other.api('POST', `/api/rag/collections/${col.id}/documents`, { title: 'x', text: 'y', mime: 'text/plain' })).status, 404);

  const s = await api('POST', '/api/rag/search', { query: 'refund within how many days', collections: [col.id] });
  assert.equal(s.body.sources[0].title, 'Refund policy');

  // 1) auto-retrieval: passages go into the system prompt before the first model call
  const auto = (await api('POST', '/api/runs', { workflow: wf('wf_kb_auto', { knowledge: { collections: 'policies', autoRetrieve: true, k: 3 } }), input: 'Can I get a refund after 30 days?' })).body;
  const r1 = await waitDone(api, auto.runId);
  assert.equal(r1.status, 'completed', r1.error);
  const ev1 = r1.events.find((e) => e.type === 'rag.retrieve');
  assert.equal(ev1?.data.via, 'auto');
  assert.equal(ev1.data.sources[0].title, 'Refund policy');
  assert.match(r1.finalOutput, /\[S1\]/, 'the answer cites the retrieved passage');

  // 2) tool use: knowledge_search, limited to the collections the node allows
  const tool = (await api('POST', '/api/runs', { workflow: wf('wf_kb_tool', { tools: [{ name: 'knowledge_search', approval: false }], permissions: { maxToolCalls: 3, knowledge: 'policies' } }), input: 'refund window' })).body;
  const r2 = await waitDone(api, tool.runId);
  assert.equal(r2.status, 'completed', r2.error);
  const res2 = r2.events.find((e) => e.type === 'tool.result' && e.data.tool === 'knowledge_search');
  assert.ok(res2?.data.ok, JSON.stringify(res2?.data));
  assert.match(res2.data.output, /\[S1\] Refund policy/);
  assert.ok(r2.events.some((e) => e.type === 'rag.retrieve' && e.data.via !== 'auto'));

  // 3) without the knowledge permission the tool is refused
  const denied = (await api('POST', '/api/runs', { workflow: wf('wf_kb_denied', { tools: [{ name: 'knowledge_search', approval: false }] }), input: 'refund window' })).body;
  const r3 = await waitDone(api, denied.runId);
  assert.ok(r3.events.some((e) => e.type === 'permission.denied' || (e.type === 'tool.result' && !e.data.ok)), 'search without permission is refused');

  // 4) the other account's agent finds nothing, even when it names the collection id
  const leak = (await other.api('POST', '/api/runs', { workflow: wf('wf_kb_leak', { knowledge: { collections: col.id, autoRetrieve: true } }), input: 'refund policy days' })).body;
  const r4 = await waitDone(other.api, leak.runId);
  const ev4 = r4.events.find((e) => e.type === 'rag.retrieve');
  assert.equal(ev4?.data.sources.length ?? 0, 0);
  assert.doesNotMatch(r4.finalOutput || '', /30 days/);

  // credits were charged for the embedding and the runs
  const billing = (await api('GET', '/api/billing')).body;
  assert.ok(billing.balance < 1000);
  // and the uploads are in the activity log
  const audit = (await api('GET', '/api/audit?action=document.')).body;
  assert.ok(audit.some((e) => e.action === 'document.upload' && e.meta.title === 'Refund policy'));
});
