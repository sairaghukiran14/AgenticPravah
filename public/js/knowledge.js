// Knowledge page: collections, document upload (read as text in the browser), and a test search.
import { api, h, fill, toast, shell, fmtDate } from './site.js';

const $ = (id) => document.getElementById(id);
await shell('/knowledge');

let cols = [];
let current = null;

async function loadCols(selectId) {
  cols = await api('GET', '/api/rag/collections');
  if (selectId) current = selectId;
  if (!cols.some((c) => c.id === current)) current = cols[0]?.id || null;
  fill($('cols'), cols.length ? cols.map((c) => h('button', { class: `col-item${c.id === current ? ' on' : ''}`, type: 'button', onClick: () => { current = c.id; loadCols(); } },
    h('span', {}, c.name), h('small', {}, `${c.documentCount} doc${c.documentCount === 1 ? '' : 's'}`))) : h('p', { class: 'fine' }, 'No collections yet.'));
  $('hint').textContent = cols.length ? cols.map((c) => `${c.id}   # ${c.name}`).join('\n') : 'Collection ids appear here once you create one.';
  $('empty-state').hidden = !!current;
  $('col-view').hidden = !current;
  $('search-card').hidden = !cols.length;
  if (current) await loadDocs();
}

async function loadDocs() {
  const c = cols.find((x) => x.id === current);
  $('col-name').textContent = c.name;
  $('col-stats').textContent = `${c.id} · ${c.documentCount} documents · ${c.chunkCount} chunks · ${(c.chars / 1000).toFixed(1)}k characters`;
  const docs = await api('GET', `/api/rag/collections/${current}/documents`);
  fill($('docs').tBodies[0], docs.length ? docs.map((d) => h('tr', {},
    h('td', {}, d.title, h('div', { class: 'fine' }, [d.source, d.mime, `${(d.chars / 1000).toFixed(1)}k chars`, d.embedModel].filter(Boolean).join(' · '))),
    h('td', { class: 'num' }, d.chunkCount),
    h('td', {}, fmtDate(d.createdAt)),
    h('td', { class: 'num' }, h('button', { class: 'btn ghost small', onClick: async () => {
      if (!confirm(`Delete "${d.title}"? Agents will no longer find it.`)) return;
      try { await api('DELETE', `/api/rag/documents/${d.id}`); await loadCols(); } catch (e) { toast(e.message, 'bad'); }
    } }, 'Delete')))) : h('tr', {}, h('td', { colspan: 4, class: 'empty' }, 'No documents yet. Drop some files above.')));
}

$('new-col').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const c = await api('POST', '/api/rag/collections', { name: e.target.name.value });
    e.target.reset();
    await loadCols(c.id);
  } catch (err) { toast(err.message, 'bad'); }
});

$('del-col').onclick = async () => {
  const c = cols.find((x) => x.id === current);
  if (!confirm(`Delete the collection "${c.name}" and all ${c.documentCount} documents in it? This can't be undone.`)) return;
  try { await api('DELETE', `/api/rag/collections/${current}`); current = null; await loadCols(); } catch (e) { toast(e.message, 'bad'); }
};

const MIME_BY_EXT = { md: 'text/markdown', markdown: 'text/markdown', html: 'text/html', htm: 'text/html', csv: 'text/csv', json: 'application/json', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml' };
async function upload(files) {
  for (const f of files) {
    if (f.size > 6_000_000) { toast(`${f.name} is too large (max ~6 MB of text)`, 'bad'); continue; }
    const ext = f.name.split('.').pop().toLowerCase();
    try {
      const text = await f.text();
      toast(`Indexing ${f.name}…`);
      const d = await api('POST', `/api/rag/collections/${current}/documents`, { title: f.name.replace(/\.[^.]+$/, ''), text, source: f.name, mime: f.type || MIME_BY_EXT[ext] || 'text/plain' });
      toast(`${f.name}: ${d.chunkCount} chunks indexed`, 'ok');
    } catch (e) {
      toast(`${f.name}: ${e.message}`, 'bad', 7000);
    }
  }
  await loadCols();
}
$('files').onchange = (e) => { upload([...e.target.files]); e.target.value = ''; };
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); upload([...e.dataTransfer.files]); });

$('paste').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const d = await api('POST', `/api/rag/collections/${current}/documents`, { title: e.target.title.value, text: e.target.text.value, mime: 'text/markdown' });
    toast(`${d.chunkCount} chunks indexed`, 'ok');
    e.target.reset();
    await loadCols();
  } catch (err) { toast(err.message, 'bad'); }
});

$('search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    const r = await api('POST', '/api/rag/search', { query: e.target.q.value, collections: current ? [current] : undefined, k: 6 });
    $('search-meta').textContent = `${r.sources.length} passages from ${cols.find((c) => c.id === current)?.name || 'all collections'} · ${r.ms} ms · ${r.embedder}`;
    fill($('hits'), r.sources.length ? r.sources.map((s) => h('article', { class: 'hit' },
      h('header', {}, h('span', { class: 'badge accent' }, s.ref), h('b', {}, s.title), s.heading ? h('span', { class: 'fine' }, s.heading) : null,
        h('span', { class: 'fine' }, `score ${Number(s.score).toFixed(3)}${s.reranked ? ' · reranked' : ''}`)),
      h('p', {}, s.text))) : h('div', { class: 'empty' }, 'No matching passages.'));
  } catch (err) { toast(err.message, 'bad'); } finally { btn.disabled = false; }
});

await loadCols();
