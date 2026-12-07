// Append-only audit log with a hash chain: each entry stores the hash of the previous one, so a
// row that is edited, deleted or inserted out of order breaks verify(). Writers take a
// transaction-scoped advisory lock, so the chain stays linear under concurrent requests.
//
// What is audited (action names): auth.login, auth.logout, auth.logout_all, workflow.create,
// workflow.update, workflow.delete, workflow.memory_clear, run.start, run.cancel, run.end,
// approval.decide, credits.grant, credits.purchase, credits.adjust, payment.order, payment.failed,
// document.upload, document.delete, collection.create, collection.delete, admin.*.
// Secrets are never logged: meta holds ids, counts and short labels only.
import crypto from 'node:crypto';

const GENESIS = '0'.repeat(64);
const LOCK_KEY = 74_101; // any constant; serialises chain writers

// jsonb does not keep key order, so meta is hashed in a key-sorted form that survives a round trip.
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const canonical = (e) => JSON.stringify([e.ts, e.user_id ?? null, e.actor, e.action, e.target_type, e.target_id, e.ip, sorted(e.meta ?? {}), e.prev_hash]);
const hashOf = (e) => crypto.createHash('sha256').update(canonical(e)).digest('hex');

export class Audit {
  constructor(db) { this.db = db; }

  /**
   * @param {object} e
   * @param {string|null} e.userId  whose account this concerns
   * @param {string} e.action
   * @param {'user'|'system'|'admin'} [e.actor]
   * @param {string} [e.targetType] @param {string} [e.targetId]
   * @param {object} [e.meta] @param {{ip?: string, userAgent?: string}} [e.req]
   */
  async log({ userId = null, action, actor = 'user', targetType = '', targetId = '', meta = {}, req = {} }) {
    return this.db.tx(async (q) => {
      await q('select pg_advisory_xact_lock($1)', [LOCK_KEY]);
      const [last] = await q('select hash from audit_log order by id desc limit 1');
      const entry = {
        ts: new Date().toISOString(), user_id: userId, actor, action, target_type: targetType, target_id: String(targetId || ''),
        ip: req.ip || '', meta: JSON.parse(JSON.stringify(meta ?? {})), prev_hash: last?.hash || GENESIS,
      };
      entry.hash = hashOf(entry);
      const [row] = await q(`insert into audit_log(ts, user_id, actor, action, target_type, target_id, ip, user_agent, meta, prev_hash, hash)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [entry.ts, userId, actor, action, targetType, entry.target_id, entry.ip, String(req.userAgent || '').slice(0, 300), entry.meta, entry.prev_hash, entry.hash]);
      return row.id;
    });
  }

  /** Entries visible to a user (their own), or to an admin (anyone, optionally filtered). */
  async list({ userId, action, before, limit = 100 } = {}) {
    const where = [];
    const params = [];
    if (userId) { params.push(userId); where.push(`user_id = $${params.length}`); }
    if (action) { params.push(`${action}%`); where.push(`action like $${params.length}`); }
    if (before) { params.push(Number(before)); where.push(`id < $${params.length}`); }
    params.push(Math.min(500, Math.max(1, Number(limit) || 100)));
    return this.db.query(`select id, ts, user_id as "userId", actor, action, target_type as "targetType", target_id as "targetId",
      ip, user_agent as "userAgent", meta from audit_log ${where.length ? 'where ' + where.join(' and ') : ''}
      order by id desc limit $${params.length}`, params);
  }

  /** Walk the whole chain. Returns { ok, count, brokenAt? }. */
  async verify() {
    let prev = GENESIS;
    let count = 0;
    let after = 0;
    for (;;) {
      const rows = await this.db.query(`select id, ts, user_id, actor, action, target_type, target_id, ip, meta, prev_hash, hash
        from audit_log where id > $1 order by id limit 1000`, [after]);
      if (!rows.length) return { ok: true, count };
      for (const r of rows) {
        const e = { ...r, ts: new Date(r.ts).toISOString() };
        if (r.prev_hash !== prev || hashOf(e) !== r.hash) return { ok: false, count, brokenAt: r.id };
        prev = r.hash;
        count++;
        after = r.id;
      }
    }
  }
}
