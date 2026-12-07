// Keeps docs/ARCHITECTURE.md (also rendered in the app at /how-it-works.html) healthy:
// every internal link resolves, every diagram is non-empty, and no diagram uses a Mermaid
// keyword as a node id (that silently breaks rendering — it happened with `graph` and `call`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '../public/js/how.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const md = await fs.readFile(path.join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8');

test('docs: every #anchor link in the architecture doc points at a heading', () => {
  const { html, headings } = render(md);
  const ids = new Set(headings.map((h) => h.id));
  for (const m of html.matchAll(/<h4 id="([^"]+)"/g)) ids.add(m[1]);
  const links = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(links.length > 10);
  const broken = links.filter((l) => !ids.has(l));
  assert.deepEqual(broken, []);
  const dupes = headings.map((h) => h.id).filter((id, i, a) => a.indexOf(id) !== i);
  assert.deepEqual(dupes, [], 'heading ids must be unique');
});

test('docs: diagrams are closed, non-empty and avoid Mermaid reserved words as node ids', () => {
  const fences = md.match(/^```/gm) || [];
  assert.equal(fences.length % 2, 0, 'unbalanced code fences');
  const blocks = [...md.matchAll(/^```mermaid\n([\s\S]*?)^```/gm)].map((m) => m[1]);
  assert.ok(blocks.length >= 15, `found ${blocks.length} diagrams`);
  const RESERVED = ['end', 'graph', 'call', 'subgraph', 'click', 'style', 'class', 'classDef', 'linkStyle', 'default', 'flowchart'];
  const problems = [];
  for (const [i, b] of blocks.entries()) {
    const [kind, ...lines] = b.trim().split('\n');
    assert.match(kind, /^(flowchart|stateDiagram-v2|sequenceDiagram|erDiagram)\b/, `diagram ${i + 1} has an unknown type`);
    if (!kind.startsWith('flowchart')) continue;
    for (const line of lines) {
      const t = line.trim();
      if (!t || t === 'end' || /^(subgraph|style|classDef|class|linkStyle|direction)\b/.test(t)) continue;
      // node ids appear at the start of a line or right after an arrow / edge label
      for (const m of t.matchAll(/(?:^|-->|-\.->|==>|\|\s*)\s*([A-Za-z_][\w]*)\s*(?=[[({]|\s*-|\s*$|\s*&)/g)) {
        if (RESERVED.includes(m[1])) problems.push(`diagram ${i + 1}: "${m[1]}" used as a node id in: ${t}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('docs: README links to the architecture doc and the doc names every test file', async () => {
  const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /docs\/ARCHITECTURE\.md/);
  const tests = (await fs.readdir(path.join(ROOT, 'test'))).filter((f) => f.endsWith('.test.js'));
  for (const f of tests) assert.ok(md.includes(f), `ARCHITECTURE.md file map should mention ${f}`);
});
