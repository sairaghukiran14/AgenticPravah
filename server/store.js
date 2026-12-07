// Tiny JSON-file persistence for workflows, run records and persisted memory.
import fs from 'node:fs/promises';
import path from 'node:path';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
export const validId = (id) => typeof id === 'string' && ID_RE.test(id);

export class Store {
  constructor(dataDir) {
    this.dir = dataDir;
    this.paths = {
      workflows: path.join(dataDir, 'workflows'),
      runs: path.join(dataDir, 'runs'),
      memory: path.join(dataDir, 'memory'),
    };
  }

  async init() {
    for (const p of Object.values(this.paths)) await fs.mkdir(p, { recursive: true });
  }

  file(kind, id) {
    if (!validId(id)) throw Object.assign(new Error('Invalid id'), { status: 400 });
    return path.join(this.paths[kind], `${id}.json`);
  }

  async read(kind, id) {
    try { return JSON.parse(await fs.readFile(this.file(kind, id), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }

  async write(kind, id, obj) {
    const f = this.file(kind, id);
    const tmp = `${f}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2));
    await fs.rename(tmp, f); // atomic replace
  }

  async remove(kind, id) {
    try { await fs.unlink(this.file(kind, id)); return true; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }

  /** All JSON objects of a kind, newest first by mtime. */
  async list(kind, { limit = 200 } = {}) {
    const names = (await fs.readdir(this.paths[kind])).filter((n) => n.endsWith('.json'));
    const withTime = await Promise.all(names.map(async (n) => {
      const f = path.join(this.paths[kind], n);
      return { f, m: (await fs.stat(f)).mtimeMs };
    }));
    withTime.sort((a, b) => b.m - a.m);
    const out = [];
    for (const { f } of withTime.slice(0, limit)) {
      try { out.push(JSON.parse(await fs.readFile(f, 'utf8'))); } catch { /* skip corrupt */ }
    }
    return out;
  }
}
