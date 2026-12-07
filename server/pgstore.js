// Tenant-scoped persistence on Postgres. Every read and write names the user, so one account can
// never see or change another's workflows, runs or memory (there is no unscoped accessor).
// The shape matches the old file Store (read/write/remove/list by kind), so route code is unchanged
// apart from picking the user's scope: `store.forUser(userId)`.
import { validId } from './store.js';

const bad = () => Object.assign(new Error('Invalid id'), { status: 400 });

export class PgStore {
  /** @param {ReturnType<import('./db.js').openDb> extends Promise<infer D> ? D : never} db */
  constructor(db, { walDir } = {}) {
    this.db = db;
    this.paths = { runs: walDir }; // write-ahead run logs stay on local disk (see runlog.js)
  }

  forUser(userId) {
    if (!userId) throw new Error('forUser needs a user id');
    const { db } = this;
    return {
      userId,
      async read(kind, id) {
        if (!validId(id)) throw bad();
        if (kind === 'workflows') return (await db.one('select doc from workflows where user_id=$1 and id=$2', [userId, id]))?.doc ?? null;
        if (kind === 'runs') return (await db.one('select record from runs where user_id=$1 and id=$2', [userId, id]))?.record ?? null;
        if (kind === 'memory') return (await db.one('select doc from memory where user_id=$1 and workflow_id=$2', [userId, id]))?.doc ?? null;
        throw new Error(`unknown kind ${kind}`);
      },
      async write(kind, id, obj) {
        if (!validId(id)) throw bad();
        if (kind === 'workflows') {
          await db.query(`insert into workflows(user_id, id, doc) values ($1,$2,$3)
            on conflict (user_id, id) do update set doc = excluded.doc, updated_at = now()`, [userId, id, obj]);
        } else if (kind === 'runs') {
          await db.query(`insert into runs(id, user_id, workflow_id, status, started_at, record, credits_mc) values ($1,$2,$3,$4,$5,$6,$7)
            on conflict (id) do update set status = excluded.status, record = excluded.record, credits_mc = excluded.credits_mc
            where runs.user_id = excluded.user_id`,
          [id, userId, obj.workflowId ?? null, obj.status, obj.startedAt ?? null, obj, Math.round(obj.creditsMc || 0)]);
        } else if (kind === 'memory') {
          await db.query(`insert into memory(user_id, workflow_id, doc) values ($1,$2,$3)
            on conflict (user_id, workflow_id) do update set doc = excluded.doc`, [userId, id, obj]);
        } else throw new Error(`unknown kind ${kind}`);
      },
      async remove(kind, id) {
        if (!validId(id)) throw bad();
        const table = { workflows: ['workflows', 'id'], runs: ['runs', 'id'], memory: ['memory', 'workflow_id'] }[kind];
        if (!table) throw new Error(`unknown kind ${kind}`);
        const rows = await db.query(`delete from ${table[0]} where user_id=$1 and ${table[1]}=$2 returning 1`, [userId, id]);
        return rows.length > 0;
      },
      async list(kind, { limit = 200 } = {}) {
        if (kind === 'workflows') return (await db.query('select doc from workflows where user_id=$1 order by updated_at desc limit $2', [userId, limit])).map((r) => r.doc);
        if (kind === 'runs') return (await db.query('select record from runs where user_id=$1 order by started_at desc nulls last limit $2', [userId, limit])).map((r) => r.record);
        throw new Error(`unknown kind ${kind}`);
      },
      /** Run summaries without loading whole traces. */
      async runSummaries(limit = 40) {
        return db.query(`select id, workflow_id as "workflowId", record->>'workflowName' as "workflowName", status,
            started_at as "startedAt", (record->>'durationMs')::int as "durationMs", record->'usage' as usage,
            left(coalesce(record->>'finalOutput', ''), 200) as "finalOutput", record->>'error' as error,
            jsonb_array_length(coalesce(record->'workflow'->'nodes', '[]'::jsonb)) as "nodeCount", credits_mc as "creditsMc"
          from runs where user_id=$1 order by started_at desc nulls last limit $2`, [userId, limit]);
      },
      // Example workflows: offered once per user (seeds.js applySeeds uses these two).
      async seedsOffered() { return new Set((await db.query('select seed_id from seeds_offered where user_id=$1', [userId])).map((r) => r.seed_id)); },
      async markSeedOffered(seedId) { await db.query('insert into seeds_offered values ($1,$2) on conflict do nothing', [userId, seedId]); },
    };
  }
}
