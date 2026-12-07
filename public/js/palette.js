// Left palette: drag (or click) to add nodes and ready-made agent presets.
import { h, icon } from './util.js';
import * as S from './store.js';

const PRESETS = {
  planner: { name: 'Planner', config: { systemPrompt: 'You are a planning agent. Break the goal into a short numbered plan.', memory: { reads: '', writeKey: 'plan', writeMode: 'replace' } } },
  researcher: { name: 'Researcher', config: { systemPrompt: 'You are a research agent. Gather the key facts needed for the task and cite where they came from. Use tools for arithmetic and the current time.', tools: [{ name: 'calculator', approval: false }, { name: 'current_time', approval: false }, { name: 'http_fetch', approval: false }], permissions: { allowedHosts: '', maxToolCalls: 6, memoryRead: '', memoryWrite: '' } } },
  writer: { name: 'Writer', config: { systemPrompt: 'You are a writing agent. Turn the material you receive into clear, well-structured prose.' } },
  critic: { name: 'Critic', config: { systemPrompt: 'You are a harsh editor. Reply with "SCORE: <1-10>" on the first line, then two sentences of feedback.' } },
  coder: { name: 'Coder', config: { systemPrompt: 'You are a careful software engineer. Inspect files before changing them and explain what you did.', tools: [{ name: 'list_files', approval: false }, { name: 'read_file', approval: false }, { name: 'write_file', approval: true }], permissions: { allowedHosts: '', maxToolCalls: 8, memoryRead: '', memoryWrite: '' } } },
  summarizer: { name: 'Summarizer', config: { systemPrompt: 'You summarize inputs into five crisp bullet points.' } },
  coordinator: { name: 'Coordinator', config: { systemPrompt: 'You coordinate other agents through shared memory. Record decisions with memory_set and check progress with memory_get.', tools: [{ name: 'memory_get', approval: false }, { name: 'memory_set', approval: false }, { name: 'memory_list', approval: false }], permissions: { allowedHosts: '', maxToolCalls: 8, memoryRead: '*', memoryWrite: '*' } } },
};

const CORE = [
  { type: 'input', label: 'Input', desc: 'Where a run starts' },
  { type: 'agent', label: 'Agent', desc: 'An LLM with tools & memory' },
  { type: 'condition', label: 'Condition', desc: 'Branch on an expression' },
  { type: 'condition', label: 'Model gate', desc: 'Branch on a yes/no from a model', preset: { name: 'Gate', config: { mode: 'llm', question: 'Is this good enough to ship?', model: 'mock/simulator' } } },
  { type: 'output', label: 'Output', desc: 'Collects the final result' },
];

export function mountPalette(root, { getCenter }) {
  const item = (type, label, desc, preset) => {
    const el = h('div', { class: `pal-item pt-${type}`, draggable: 'true', title: desc, tabindex: 0, role: 'button' },
      h('span', { class: 'pal-icon' }, icon(type, 16)),
      h('div', null, h('div', { class: 'pal-label' }, label), h('div', { class: 'pal-desc' }, desc)));
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-pravah-node', JSON.stringify({ type, preset }));
      e.dataTransfer.effectAllowed = 'copy';
    });
    const add = () => {
      const c = getCenter();
      const jitter = (S.state.wf.nodes.length % 5) * 24;
      S.addNode(type, Math.round((c.x - 120 + jitter) / 10) * 10, Math.round((c.y - 40 + jitter) / 10) * 10, preset);
    };
    el.addEventListener('click', add);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); add(); } });
    return el;
  };
  root.replaceChildren(
    h('div', { class: 'pal-title' }, 'Nodes'),
    ...CORE.map((c) => item(c.type, c.label, c.desc, c.preset)),
    h('div', { class: 'pal-title' }, 'Agent presets'),
    ...Object.values(PRESETS).map((p) => item('agent', p.name, clipDesc(p.config.systemPrompt), p)),
    h('div', { class: 'pal-foot' }, 'Drag onto the canvas, or click to add at the center. Connect by dragging from a node\'s right-hand port.'),
  );
}

const clipDesc = (s) => (s.length > 46 ? s.slice(0, 45) + '…' : s);
