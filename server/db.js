// Database access. Postgres in production (DATABASE_URL), PGlite (Postgres compiled to WASM,
// in-process, with pgvector) for local development and tests, so both run the same SQL.
//
//   const db = await openDb();            // DATABASE_URL, else PGlite in PRAVAH_DATA/pg
//   await db.query('select 1 where $1', [true]);
//   await db.tx(async (q) => { await q('update …'); await q('insert …'); });   // one transaction
//
// Migrations are plain SQL, applied in order inside a transaction and recorded in
// schema_migrations; a migration never changes once released (add a new one instead).
import path from 'node:path';
import fs from 'node:fs/promises';

const MIGRATIONS = [
  // 1 — accounts, sessions, tenant-scoped workflows/runs/memory, credits, payments, audit log
  `
  create table users (
    id            text primary key,
    email         text not null unique,
    name          text not null default '',
    picture       text not null default '',
    google_sub    text unique,
    role          text not null default 'user' check (role in ('user', 'admin')),
    balance_mc    bigint not null default 0,          -- credits × 1000 (millicredits)
    disabled      boolean not null default false,
    created_at    timestamptz not null default now(),
    last_login_at timestamptz
  );
  create table sessions (
    id_hash      text primary key,                    -- sha256 of the cookie value; the value itself is never stored
    user_id      text not null references users(id) on delete cascade,
    created_at   timestamptz not null default now(),
    expires_at   timestamptz not null,
    last_seen_at timestamptz not null default now(),
    ip           text not null default '',
    user_agent   text not null default ''
  );
  create index sessions_user on sessions(user_id);
  create table oauth_states (
    state         text primary key,
    code_verifier text not null,
    nonce         text not null,
    return_to     text not null default '/app',
    created_at    timestamptz not null default now()
  );
  create table workflows (
    user_id    text not null references users(id) on delete cascade,
    id         text not null,
    doc        jsonb not null,
    updated_at timestamptz not null default now(),
    primary key (user_id, id)
  );
  create table runs (
    id          text primary key,
    user_id     text not null references users(id) on delete cascade,
    workflow_id text,
    status      text not null,
    started_at  timestamptz,
    record      jsonb not null,
    credits_mc  bigint not null default 0
  );
  create index runs_user_started on runs(user_id, started_at desc);
  create table memory (
    user_id     text not null references users(id) on delete cascade,
    workflow_id text not null,
    doc         jsonb not null,
    primary key (user_id, workflow_id)
  );
  create table seeds_offered (
    user_id text not null references users(id) on delete cascade,
    seed_id text not null,
    primary key (user_id, seed_id)
  );
  create table credit_ledger (
    id            bigserial primary key,
    user_id       text not null references users(id) on delete cascade,
    delta_mc      bigint not null,
    balance_mc    bigint not null,                     -- balance after this entry
    kind          text not null check (kind in ('grant', 'purchase', 'usage', 'refund', 'adjust')),
    ref           text not null default '',
    meta          jsonb not null default '{}',
    created_at    timestamptz not null default now()
  );
  create index credit_ledger_user on credit_ledger(user_id, id desc);
  create unique index credit_ledger_purchase_once on credit_ledger(ref) where kind = 'purchase';
  create table payments (
    order_id    text primary key,
    user_id     text not null references users(id) on delete cascade,
    pack_id     text not null,
    amount      integer not null,                      -- smallest currency unit (paise)
    currency    text not null,
    credits     integer not null,
    status      text not null default 'created' check (status in ('created', 'paid', 'failed')),
    payment_id  text,
    created_at  timestamptz not null default now(),
    paid_at     timestamptz
  );
  create index payments_user on payments(user_id, created_at desc);
  create table audit_log (
    id          bigserial primary key,
    ts          timestamptz not null default now(),
    user_id     text,
    actor       text not null default 'user',
    action      text not null,
    target_type text not null default '',
    target_id   text not null default '',
    ip          text not null default '',
    user_agent  text not null default '',
    meta        jsonb not null default '{}',
    prev_hash   text not null,
    hash        text not null
  );
  create index audit_user on audit_log(user_id, id desc);
  create index audit_action on audit_log(action, id desc);
  `,
  // 2 — knowledge base for RAG: collections → documents → chunks (pgvector + full-text)
  `
  create extension if not exists vector;
  create table rag_collections (
    id          text primary key,
    user_id     text not null references users(id) on delete cascade,
    name        text not null,
    description text not null default '',
    created_at  timestamptz not null default now(),
    unique (user_id, name)
  );
  create table rag_documents (
    id            text primary key,
    user_id       text not null references users(id) on delete cascade,
    collection_id text not null references rag_collections(id) on delete cascade,
    title         text not null,
    source        text not null default '',
    mime          text not null default 'text/plain',
    chars         integer not null,
    content_hash  text not null,
    chunk_count   integer not null default 0,
    embed_model   text not null,
    created_at    timestamptz not null default now(),
    unique (collection_id, content_hash)
  );
  create table rag_chunks (
    id            bigserial primary key,
    user_id       text not null references users(id) on delete cascade,
    collection_id text not null references rag_collections(id) on delete cascade,
    document_id   text not null references rag_documents(id) on delete cascade,
    ord           integer not null,
    heading       text not null default '',
    content       text not null,
    tokens        integer not null,
    embedding     vector(1024) not null,
    tsv           tsvector generated always as (to_tsvector('english', heading || ' ' || content)) stored
  );
  create index rag_chunks_scope on rag_chunks(user_id, collection_id);
  create index rag_chunks_doc on rag_chunks(document_id, ord);
  create index rag_chunks_embedding on rag_chunks using hnsw (embedding vector_cosine_ops);
  create index rag_chunks_tsv on rag_chunks using gin(tsv);
  `,
];

/** Wrap a pg Pool or a PGlite instance behind one small interface. */
function wrap(kind, raw) {
  const query = async (sql, params = []) => (await raw.query(sql, params)).rows;
  return {
    kind,
    raw,
    query,
    one: async (sql, params) => (await query(sql, params))[0] ?? null,
    async tx(fn) {
      if (kind === 'pglite') return raw.transaction((t) => fn(async (sql, params = []) => (await t.query(sql, params)).rows));
      const client = await raw.connect();
      try {
        await client.query('begin');
        const out = await fn(async (sql, params = []) => (await client.query(sql, params)).rows);
        await client.query('commit');
        return out;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        throw e;
      } finally { client.release(); }
    },
    close: () => (kind === 'pglite' ? raw.close() : raw.end()),
  };
}

/**
 * @param {object} [o]
 * @param {string} [o.url]      Postgres URL (default DATABASE_URL)
 * @param {string} [o.dataDir]  PGlite directory when there is no URL; 'memory' = in-memory
 */
export async function openDb({ url = process.env.DATABASE_URL, dataDir } = {}) {
  let db;
  if (url) {
    const { default: pg } = await import('pg');
    pg.types.setTypeParser(20, (v) => Number(v)); // int8 → number, as PGlite returns it (balances stay far below 2^53)
    const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PRAVAH_DB_POOL) || 10 });
    db = wrap('pg', pool);
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const { vector } = await import('@electric-sql/pglite-pgvector');
    const memory = !dataDir || dataDir === 'memory';
    if (!memory) await fs.mkdir(path.dirname(dataDir), { recursive: true });
    db = wrap('pglite', await PGlite.create(memory ? undefined : dataDir, { extensions: { vector } }));
  }
  await migrate(db);
  return db;
}

async function migrate(db) {
  await db.query('create table if not exists schema_migrations (version integer primary key, applied_at timestamptz not null default now())');
  const done = new Set((await db.query('select version from schema_migrations')).map((r) => r.version));
  for (let i = 0; i < MIGRATIONS.length; i++) {
    const version = i + 1;
    if (done.has(version)) continue;
    // A migration has several statements: run it as one simple query, in one transaction.
    if (db.kind === 'pglite') {
      await db.raw.transaction(async (t) => {
        await t.exec(MIGRATIONS[i]);
        await t.query('insert into schema_migrations(version) values ($1)', [version]);
      });
    } else {
      await db.tx(async (q) => {
        await q(MIGRATIONS[i]);
        await q('insert into schema_migrations(version) values ($1)', [version]);
      });
    }
  }
}

export const MIGRATION_COUNT = () => MIGRATIONS.length;
