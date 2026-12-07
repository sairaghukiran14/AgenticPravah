// Knowledge base and retrieval (RAG), per account.
//
// Ingest: normalise text → split on structure (markdown headings, then paragraphs, then sentences)
// into ~350-token chunks with a one-paragraph overlap → prefix every chunk with its document title
// and heading path ("contextual header") before embedding, so a chunk that says "it costs ₹499"
// still knows it is about the Starter plan → store the vector (pgvector) and a full-text index.
// Identical documents in a collection are stored once (content hash).
//
// Search ("advanced RAG"):
//   1. hybrid retrieval: top 40 by vector similarity + top 40 by full-text rank (websearch syntax)
//   2. reciprocal-rank fusion (k = 60) of the two lists
//   3. rerank the best 24 with Voyage rerank-2.5 (skipped without a key)
//   4. drop near-duplicates, keep the top k, and expand each hit with its neighbouring chunks
//   5. return numbered sources [S1]… with document, heading and score, ready to cite
//
// Embeddings: Voyage AI (voyage-4, 1024 dims) when VOYAGE_API_KEY is set. Otherwise a local
// feature-hashing embedder keeps everything working offline (keyword-level quality only).
import crypto from 'node:crypto';
import { newId } from './auth.js';

export const DIMS = 1024;
const CHUNK_TOKENS = 350;
const MAX_DOC_CHARS = 2_000_000;
const MAX_DOCS_PER_COLLECTION = 500;
const approxTokens = (s) => Math.ceil(String(s).length / 4);
const status = (code, message) => Object.assign(new Error(message), { status: code });

// ------------------------------------------------------------------ embedders
export function voyageEmbedder({ apiKey = process.env.VOYAGE_API_KEY, model = process.env.VOYAGE_EMBED_MODEL || 'voyage-4',
  rerankModel = process.env.VOYAGE_RERANK_MODEL || 'rerank-2.5', baseUrl = process.env.VOYAGE_API_URL || 'https://api.voyageai.com' } = {}) {
  const call = async (pathname, body) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${baseUrl}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body) });
      if ((res.status === 429 || res.status >= 500) && attempt < 3) { await new Promise((r) => setTimeout(r, 700 * 2 ** attempt)); continue; }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw status(502, `Voyage AI ${res.status}: ${json.detail || res.statusText}`);
      return json;
    }
  };
  return {
    label: `Voyage AI (${model}, rerank ${rerankModel})`,
    model,
    canRerank: true,
    async embed(texts, inputType) {
      const out = new Array(texts.length);
      let tokens = 0;
      for (let i = 0; i < texts.length; i += 128) { // stay well inside the per-request limits
        const batch = texts.slice(i, i + 128);
        const r = await call('/v1/embeddings', { input: batch, model, input_type: inputType, output_dimension: DIMS });
        for (const d of r.data) out[i + d.index] = d.embedding;
        tokens += r.usage?.total_tokens || 0;
      }
      return { vectors: out, tokens };
    },
    async rerank(query, documents, topK) {
      const r = await call('/v1/rerank', { query, documents, model: rerankModel, top_k: topK });
      return { results: r.data.map((d) => ({ index: d.index, score: d.relevance_score })), tokens: r.usage?.total_tokens || 0 };
    },
  };
}

/** Offline embedder: signed feature hashing of word unigrams + bigrams, L2-normalised. */
export function localEmbedder() {
  const vec = (text) => {
    const v = new Float32Array(DIMS);
    const words = String(text).toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]+/gu) || [];
    const add = (term, w) => {
      const h = crypto.createHash('md5').update(term).digest();
      const i = h.readUInt32LE(0) % DIMS;
      v[i] += (h[4] & 1 ? 1 : -1) * w;
    };
    for (let i = 0; i < words.length; i++) {
      add(stem(words[i]), 1);
      if (i + 1 < words.length) add(`${stem(words[i])}_${stem(words[i + 1])}`, 0.5);
    }
    const n = Math.hypot(...v) || 1;
    return Array.from(v, (x) => x / n);
  };
  return {
    label: 'local hashing (offline; set VOYAGE_API_KEY for semantic search)',
    model: 'local-hash-1024',
    canRerank: false,
    async embed(texts) { return { vectors: texts.map(vec), tokens: 0 }; },
  };
}
const stem = (w) => w.replace(/(ing|edly|ed|es|s)$/u, '') || w; // crude, only for the offline embedder

export const defaultEmbedder = () => (process.env.VOYAGE_API_KEY ? voyageEmbedder() : localEmbedder());

// ------------------------------------------------------------------ text → chunks
export function normalizeText(text, mime = 'text/plain') {
  let t = String(text ?? '');
  if (/html/.test(mime)) {
    t = t.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, h) => `\n\n${'#'.repeat(Number(n))} ${h.replace(/<[^>]+>/g, '')}\n\n`)
      .replace(/<(br|\/p|\/div|\/li|\/tr)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }
  return t.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Split into chunks that follow the document's structure. Each chunk: { heading, content, tokens }.
 * heading is the markdown heading path ("Pricing › Refunds"); a paragraph is never split unless it
 * alone is larger than a chunk (then it is split on sentences).
 */
export function chunkText(text, { maxTokens = CHUNK_TOKENS } = {}) {
  const sections = [];
  const path = [];
  let buf = [];
  const flush = () => { if (buf.join('').trim()) sections.push({ heading: path.filter(Boolean).join(' › '), paras: buf.join('\n').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean) }); buf = []; };
  for (const line of text.split('\n')) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (m) { flush(); path.length = m[1].length - 1; path[m[1].length - 1] = m[2].trim(); }
    else buf.push(line);
  }
  flush();

  const chunks = [];
  for (const s of sections) {
    const pieces = [];
    for (const p of s.paras) {
      if (approxTokens(p) <= maxTokens) { pieces.push(p); continue; }
      let cur = '';
      for (const sent of p.match(/[^.!?\n]+[.!?]*\s*/g) || [p]) {
        if (approxTokens(cur + sent) > maxTokens && cur) { pieces.push(cur.trim()); cur = ''; }
        if (approxTokens(sent) > maxTokens) { for (let i = 0; i < sent.length; i += maxTokens * 4) pieces.push(sent.slice(i, i + maxTokens * 4)); continue; }
        cur += sent;
      }
      if (cur.trim()) pieces.push(cur.trim());
    }
    let cur = [];
    let tok = 0;
    for (const p of pieces) {
      const t = approxTokens(p);
      if (tok + t > maxTokens && cur.length) {
        chunks.push({ heading: s.heading, content: cur.join('\n\n') });
        const last = cur.at(-1); // overlap: carry the last paragraph when it is small
        cur = approxTokens(last) <= maxTokens / 4 ? [last] : [];
        tok = cur.length ? approxTokens(last) : 0;
      }
      cur.push(p);
      tok += t;
    }
    if (cur.length) chunks.push({ heading: s.heading, content: cur.join('\n\n') });
  }
  return chunks.map((c) => ({ ...c, tokens: approxTokens(c.content) }));
}

const contextual = (title, c) => `${title}${c.heading ? ` › ${c.heading}` : ''}\n\n${c.content}`;
const toVector = (v) => `[${v.map((x) => (Number.isFinite(x) ? Number(x.toFixed(6)) : 0)).join(',')}]`;

// ------------------------------------------------------------------ store + search
export class Rag {
  constructor({ db, embedder = defaultEmbedder() }) {
    this.db = db;
    this.embedder = embedder;
  }

  forUser(userId) {
    const { db, embedder } = this;
    const owned = async (collectionId) => {
      const c = await db.one('select * from rag_collections where id=$1 and user_id=$2', [collectionId, userId]);
      if (!c) throw status(404, 'Collection not found');
      return c;
    };
    const api = {
      async collections() {
        return db.query(`select c.id, c.name, c.description, c.created_at as "createdAt",
            count(d.id)::int as "documentCount", coalesce(sum(d.chunk_count), 0)::int as "chunkCount", coalesce(sum(d.chars), 0)::int as chars
          from rag_collections c left join rag_documents d on d.collection_id = c.id
          where c.user_id=$1 group by c.id order by c.created_at`, [userId]);
      },
      async createCollection({ name, description = '' }) {
        name = String(name || '').trim().slice(0, 80);
        if (!name) throw status(400, 'Give the collection a name');
        if (!/^[\p{L}\p{N} _.-]+$/u.test(name)) throw status(400, 'Use letters, digits, spaces, _ . or - in the name');
        const n = await db.one('select count(*)::int n from rag_collections where user_id=$1', [userId]);
        if (n.n >= 50) throw status(400, 'You can have at most 50 collections');
        const id = newId('col');
        try {
          await db.query('insert into rag_collections(id, user_id, name, description) values ($1,$2,$3,$4)', [id, userId, name, String(description).slice(0, 500)]);
        } catch (e) {
          if (/unique|duplicate/i.test(e.message)) throw status(409, `You already have a collection called "${name}"`);
          throw e;
        }
        return { id, name, description: String(description).slice(0, 500), documentCount: 0, chunkCount: 0 };
      },
      async deleteCollection(id) { await owned(id); await db.query('delete from rag_collections where id=$1 and user_id=$2', [id, userId]); },
      async documents(collectionId) {
        await owned(collectionId);
        return db.query(`select id, title, source, mime, chars, chunk_count as "chunkCount", embed_model as "embedModel", created_at as "createdAt"
          from rag_documents where collection_id=$1 and user_id=$2 order by created_at desc`, [collectionId, userId]);
      },
      async deleteDocument(id) {
        const rows = await db.query('delete from rag_documents where id=$1 and user_id=$2 returning id', [id, userId]);
        if (!rows.length) throw status(404, 'Document not found');
      },

      /** Ingest one document. `charge` is called with the embedding usage. */
      async addDocument(collectionId, { title, text, source = '', mime = 'text/plain' }, { charge } = {}) {
        await owned(collectionId);
        title = String(title || 'Untitled').trim().slice(0, 200) || 'Untitled';
        mime = String(mime || 'text/plain').slice(0, 80);
        if (!/^(text\/|application\/(json|xml|x-ndjson))/.test(mime)) throw status(415, `Unsupported file type ${mime}. Upload text, Markdown, HTML, CSV or JSON.`);
        const clean = normalizeText(text, mime);
        if (!clean) throw status(400, 'The document is empty');
        if (clean.length > MAX_DOC_CHARS) throw status(413, `Documents are limited to ${MAX_DOC_CHARS.toLocaleString('en-US')} characters`);
        const count = await db.one('select count(*)::int n from rag_documents where collection_id=$1', [collectionId]);
        if (count.n >= MAX_DOCS_PER_COLLECTION) throw status(400, `A collection holds at most ${MAX_DOCS_PER_COLLECTION} documents`);
        const hash = crypto.createHash('sha256').update(clean).digest('hex');
        const dup = await db.one('select id, title from rag_documents where collection_id=$1 and content_hash=$2', [collectionId, hash]);
        if (dup) throw status(409, `This document is already in the collection (as "${dup.title}")`);
        const chunks = chunkText(clean);
        const { vectors, tokens } = await embedder.embed(chunks.map((c) => contextual(title, c)), 'document');
        if (tokens && charge) await charge({ model: 'voyage-embed', usage: { input: tokens, output: 0 }, kind: 'embed' });
        const id = newId('doc');
        await db.tx(async (q) => {
          await q(`insert into rag_documents(id, user_id, collection_id, title, source, mime, chars, content_hash, chunk_count, embed_model)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, userId, collectionId, title, String(source).slice(0, 500), mime, clean.length, hash, chunks.length, embedder.model]);
          for (let i = 0; i < chunks.length; i++) {
            await q(`insert into rag_chunks(user_id, collection_id, document_id, ord, heading, content, tokens, embedding)
              values ($1,$2,$3,$4,$5,$6,$7,$8)`, [userId, collectionId, id, i, chunks[i].heading, chunks[i].content, chunks[i].tokens, toVector(vectors[i])]);
          }
        });
        return { id, title, chunkCount: chunks.length, chars: clean.length, embedTokens: tokens };
      },

      /**
       * Hybrid search with fusion, reranking and neighbour expansion.
       * @param {string} query
       * @param {{collections?: string[], k?: number, expand?: boolean, charge?: Function}} [o]
       *        collections: ids or names; omitted = all of the user's collections
       */
      async search(query, { collections, k = 6, expand = true, charge } = {}) {
        const t0 = Date.now();
        query = String(query || '').trim().slice(0, 2000);
        if (!query) throw status(400, 'Empty query');
        k = Math.min(20, Math.max(1, Number(k) || 6));
        const all = await db.query('select id, name from rag_collections where user_id=$1', [userId]);
        const wanted = collections?.length
          ? all.filter((c) => collections.includes(c.id) || collections.includes(c.name) || collections.includes('*'))
          : all;
        if (!wanted.length) return { query, sources: [], ms: Date.now() - t0, note: collections?.length ? 'No matching collections' : 'No collections yet' };
        const ids = wanted.map((c) => c.id);
        const usage = { embedTokens: 0, rerankTokens: 0 };

        const { vectors, tokens } = await embedder.embed([query], 'query');
        usage.embedTokens = tokens;
        if (tokens && charge) await charge({ model: 'voyage-embed', usage: { input: tokens, output: 0 }, kind: 'embed' });
        const [byVector, byText] = await Promise.all([
          db.query(`select id from rag_chunks where user_id=$1 and collection_id = any($2) order by embedding <=> $3 limit 40`, [userId, ids, toVector(vectors[0])]),
          db.query(`select id from rag_chunks where user_id=$1 and collection_id = any($2) and tsv @@ websearch_to_tsquery('english', $3)
            order by ts_rank_cd(tsv, websearch_to_tsquery('english', $3)) desc limit 40`, [userId, ids, query]),
        ]);
        // Reciprocal-rank fusion: robust to the two scores being on different scales.
        const fused = new Map();
        for (const list of [byVector, byText]) list.forEach((r, i) => fused.set(r.id, (fused.get(r.id) || 0) + 1 / (60 + i + 1)));
        let ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([id, score]) => ({ id, score }));
        if (!ranked.length) return { query, sources: [], ms: Date.now() - t0, usage };
        const rows = await db.query(`select c.id, c.document_id, c.ord, c.heading, c.content, d.title, d.source, c.collection_id
          from rag_chunks c join rag_documents d on d.id = c.document_id where c.id = any($1) and c.user_id=$2`, [ranked.map((r) => r.id), userId]);
        const byId = new Map(rows.map((r) => [Number(r.id), r]));
        ranked = ranked.map((r) => ({ ...r, row: byId.get(Number(r.id)) })).filter((r) => r.row);

        if (embedder.canRerank && ranked.length > 1) {
          const rr = await embedder.rerank(query, ranked.map((r) => contextual(r.row.title, r.row)), Math.min(ranked.length, k * 2));
          usage.rerankTokens = rr.tokens;
          if (rr.tokens && charge) await charge({ model: 'voyage-rerank', usage: { input: rr.tokens, output: 0 }, kind: 'rerank' });
          ranked = rr.results.map((x) => ({ ...ranked[x.index], score: x.score, reranked: true }));
        }
        // Drop near-duplicates (same document, adjacent chunk already chosen) to keep sources diverse.
        const chosen = [];
        for (const r of ranked) {
          if (chosen.some((c) => c.row.document_id === r.row.document_id && Math.abs(c.row.ord - r.row.ord) <= 1)) continue;
          chosen.push(r);
          if (chosen.length >= k) break;
        }
        // Neighbour expansion: show each hit with the chunk before and after it, for context.
        const sources = [];
        for (const [i, r] of chosen.entries()) {
          let text = r.row.content;
          if (expand) {
            const around = await db.query(`select ord, content from rag_chunks where document_id=$1 and ord between $2 and $3 order by ord`, [r.row.document_id, r.row.ord - 1, r.row.ord + 1]);
            text = around.map((a) => a.content).join('\n\n');
          }
          sources.push({
            ref: `S${i + 1}`, chunkId: Number(r.row.id), documentId: r.row.document_id, collectionId: r.row.collection_id,
            title: r.row.title, heading: r.row.heading, source: r.row.source, score: Number(r.score.toFixed(4)), reranked: !!r.reranked,
            text: text.slice(0, 6000),
          });
        }
        return { query, sources, ms: Date.now() - t0, usage, embedder: embedder.model };
      },
    };
    return api;
  }
}

/** Sources → a context block a model can cite from. */
export function formatSources(result) {
  if (!result.sources.length) return `No knowledge-base passages matched "${result.query}".`;
  return [
    `Knowledge-base passages for "${result.query}". Cite them as [S1], [S2]… and say so when they do not answer the question.`,
    ...result.sources.map((s) => `[${s.ref}] ${s.title}${s.heading ? ` › ${s.heading}` : ''}${s.source ? ` (${s.source})` : ''}\n${s.text}`),
  ].join('\n\n---\n\n');
}
