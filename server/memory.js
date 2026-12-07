// Shared memory blackboard. Every agent in a run reads/writes the same store;
// each entry remembers who wrote it and how many times it changed.

/** Does `key` match a comma/space separated list of glob patterns ("*" wildcards)? */
export function keyAllowed(patterns, key) {
  const list = String(patterns || '').split(/[\s,]+/).filter(Boolean);
  return list.some((p) => {
    if (p === '*') return true;
    const re = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return re.test(key);
  });
}

export class Memory {
  constructor(initial = {}) {
    this.entries = new Map();
    for (const [k, v] of Object.entries(initial || {})) {
      if (v && typeof v === 'object' && 'value' in v) this.entries.set(k, { ...v });
      else this.entries.set(k, { value: String(v), version: 1, writtenBy: 'seed', at: new Date().toISOString() });
    }
  }
  has(key) { return this.entries.has(key); }
  get(key) { return this.entries.get(key)?.value; }
  keys() { return [...this.entries.keys()]; }
  set(key, value, { by = 'system', mode = 'replace' } = {}) {
    const k = String(key).trim();
    if (!k) throw new Error('Memory key is empty');
    if (k.length > 120) throw new Error('Memory key too long (max 120 chars)');
    const prev = this.entries.get(k);
    let next = String(value ?? '');
    if (mode === 'append' && prev) next = `${prev.value}\n\n${next}`;
    if (next.length > 200_000) throw new Error('Memory value too large (max 200k chars)');
    const entry = { value: next, version: (prev?.version || 0) + 1, writtenBy: by, at: new Date().toISOString() };
    this.entries.set(k, entry);
    return entry;
  }
  delete(key) { return this.entries.delete(key); }
  /** {key: value} */
  values() { return Object.fromEntries([...this.entries].map(([k, e]) => [k, e.value])); }
  /** {key: {value, version, writtenBy, at}} */
  toJSON() { return Object.fromEntries(this.entries); }
}
