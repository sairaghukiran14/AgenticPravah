// "How it works" page: renders docs/ARCHITECTURE.md (the single source of truth) with a table of
// contents and Mermaid diagrams. If the diagram library cannot be loaded (offline), diagrams fall
// back to their readable source so nothing is lost.
const MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.esm.min.mjs';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// GitHub-style heading ids, so links written in the markdown work both here and on GitHub.
const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, '').replace(/[`*_]/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');

function inline(src) {
  const codes = [];
  let s = esc(src).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = s
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${u}">${t}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

function splitRow(line) {
  const cells = [];
  let cur = '', tick = false;
  for (const ch of line.trim().replace(/^\|/, '').replace(/\|$/, '')) {
    if (ch === '`') tick = !tick;
    if (ch === '|' && !tick) { cells.push(cur.trim()); cur = ''; } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

export function render(md) {
  const lines = md.replace(/\r/g, '').split('\n');
  const out = [], headings = [];
  const used = new Map(); // GitHub de-duplicates repeated heading ids as id, id-1, id-2…
  let i = 0, diagram = 0;
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l || '');
  const startsBlock = (l) => /^(#{1,4}\s|```|>|\s*[-*]\s|\s*\d+\.\s|---+\s*$|\|)/.test(l);

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = /^```(\w*)/.exec(line);
    if (fence) {
      const body = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) body.push(lines[i]);
      i++;
      const code = body.join('\n');
      if (fence[1] === 'mermaid') {
        out.push(`<figure class="diagram" data-n="${++diagram}"><div class="mmd" data-src="${esc(code)}"><pre class="pending">${esc(code)}</pre></div></figure>`);
      } else {
        out.push(`<pre class="code" data-lang="${fence[1]}"><code>${esc(code)}</code></pre>`);
      }
      continue;
    }

    const hd = /^(#{1,4})\s+(.*)$/.exec(line);
    if (hd) {
      const level = hd[1].length, text = hd[2].trim(), base = slug(text);
      const n = used.get(base) || 0;
      used.set(base, n + 1);
      const id = n ? `${base}-${n}` : base;
      if (level <= 3) headings.push({ level, text: text.replace(/[`*]/g, ''), id });
      out.push(`<h${level} id="${id}"><a class="anchor" href="#${id}" aria-label="Link to this section">#</a>${inline(text)}</h${level}>`);
      i++; continue;
    }

    if (/^---+\s*$/.test(line)) { out.push('<hr>'); i++; continue; }

    if (line.startsWith('>')) {
      const body = [];
      for (; i < lines.length && lines[i].startsWith('>'); i++) body.push(lines[i].replace(/^>\s?/, ''));
      out.push(`<blockquote>${inline(body.join(' '))}</blockquote>`);
      continue;
    }

    if (line.trim().startsWith('|') && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows = [];
      for (; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(splitRow(lines[i]));
      out.push(`<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }

    const li = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (m) {
          const task = /^\[( |x)\]\s+(.*)$/.exec(m[3]);
          items.push({ indent: m[1].length, text: task ? task[2] : m[3], task: task ? task[1] === 'x' : null });
          i++;
        } else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length) { items[items.length - 1].text += ' ' + lines[i].trim(); i++; }
        else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      const hasTasks = items.some((x) => x.task !== null);
      let html = `<${tag}${hasTasks ? ' class="tasks"' : ''}>`, depth = 0;
      for (const it of items) {
        const d = it.indent >= 2 ? 1 : 0;
        while (depth < d) { html += `<${tag}>`; depth++; }
        while (depth > d) { html += `</${tag}>`; depth--; }
        const box = it.task === null ? '' : `<input type="checkbox" ${it.task ? 'checked' : ''} aria-label="check"> `;
        html += `<li>${box}${inline(it.text)}</li>`;
      }
      while (depth > 0) { html += `</${tag}>`; depth--; }
      out.push(html + `</${tag}>`);
      continue;
    }

    const para = [];
    for (; i < lines.length && lines[i].trim() && !(para.length && startsBlock(lines[i])); i++) para.push(lines[i].trim());
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return { html: out.join('\n'), headings };
}

function buildToc(headings, tocEl) {
  const frag = document.createDocumentFragment();
  const title = document.createElement('div');
  title.className = 'toc-title';
  title.textContent = 'On this page';
  frag.append(title);
  for (const h of headings) {
    if (h.level === 1) continue;
    const a = document.createElement('a');
    a.href = `#${h.id}`;
    a.textContent = h.text;
    a.className = `lvl${h.level}`;
    a.dataset.id = h.id;
    frag.append(a);
  }
  tocEl.replaceChildren(frag);
  const links = new Map([...tocEl.querySelectorAll('a')].map((a) => [a.dataset.id, a]));
  const obs = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      links.forEach((l) => l.classList.remove('active'));
      links.get(e.target.id)?.classList.add('active');
    }
  }, { rootMargin: '-10% 0px -80% 0px' });
  headings.forEach((h) => { const el = document.getElementById(h.id); if (el && links.has(h.id)) obs.observe(el); });
}

async function renderDiagrams(root) {
  const blocks = [...root.querySelectorAll('.mmd')];
  if (!blocks.length) return { ok: 0, failed: 0 };
  let mermaid;
  try {
    mermaid = (await import(MERMAID_URL)).default;
    const dark = !matchMedia('(prefers-color-scheme: light)').matches;
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default', flowchart: { htmlLabels: true, curve: 'basis' }, sequence: { useMaxWidth: true } });
  } catch (e) {
    for (const b of blocks) b.insertAdjacentHTML('beforebegin', '<div class="note warn">Diagram library could not be loaded (offline?). Showing the diagram source instead.</div>');
    return { ok: 0, failed: blocks.length, error: String(e) };
  }
  let ok = 0, failed = 0;
  for (const [n, b] of blocks.entries()) {
    try {
      const { svg } = await mermaid.render(`mmd${n}`, b.dataset.src);
      b.innerHTML = svg;
      b.classList.add('rendered');
      ok++;
    } catch (e) {
      failed++;
      b.insertAdjacentHTML('beforebegin', `<div class="note bad">Diagram ${n + 1} failed to render: ${esc(String(e.message || e).split('\n')[0])}</div>`);
      document.querySelector(`#mmd${n}`)?.remove();
    }
  }
  return { ok, failed };
}

function setupFilter(docEl, input) {
  // Group content into sections (an h2 plus everything until the next h2) and hide non-matching ones.
  const sections = [];
  let cur = null;
  for (const el of [...docEl.children]) {
    if (el.tagName === 'H2') { cur = { head: el, nodes: [el] }; sections.push(cur); } else if (cur) cur.nodes.push(el);
  }
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    for (const s of sections) {
      const hit = !q || s.nodes.some((n) => n.textContent.toLowerCase().includes(q) || n.dataset?.src?.toLowerCase().includes(q));
      s.nodes.forEach((n) => { n.hidden = !hit; });
    }
  });
}

async function main() {
  const docEl = document.getElementById('doc');
  const res = await fetch('/docs/ARCHITECTURE.md');
  if (!res.ok) { docEl.textContent = `Could not load the architecture document (${res.status}).`; return; }
  const { html, headings } = render(await res.text());
  docEl.innerHTML = html;
  buildToc(headings, document.getElementById('toc'));
  setupFilter(docEl, document.getElementById('filter'));
  if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
  window.__howStatus = { state: 'text-ready', headings: headings.length };
  const r = await renderDiagrams(docEl);
  window.__howStatus = { state: 'done', headings: headings.length, diagrams: r };
  if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
}

if (typeof document !== 'undefined') main().catch((e) => { document.getElementById('doc').textContent = `Failed to render: ${e.message}`; });
