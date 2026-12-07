// Model providers. All speak one provider-neutral shape (Anthropic content blocks):
//   complete({model, system, messages, tools, temperature, maxTokens, signal})
//     -> { content: [{type:'text',text} | {type:'tool_use',id,name,input}], stopReason, usage:{input,output} }
//
// `mock/*`   : deterministic offline simulator so the whole OS can be explored without a key.
// `claude-*` : Anthropic Messages API (set ANTHROPIC_API_KEY).
import { uid } from '../shared/graph.js';

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
  });

const approxTokens = (s) => Math.max(1, Math.ceil(String(s).length / 4));

// ---------------------------------------------------------------- mock
const textOf = (m) => (typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

const mockProvider = {
  id: 'mock',
  label: 'Simulator',
  available: () => true,
  async complete({ model, system = '', messages, tools = [], maxTokens = 2048, signal }) {
    await sleep(180 + Math.random() * 260, signal);
    const userText = textOf(messages.find((m) => m.role === 'user') || { content: '' });
    const used = new Set();
    let lastToolResult = '';
    for (const m of messages) {
      if (typeof m.content === 'string') continue;
      for (const b of m.content) {
        if (b.type === 'tool_use') used.add(b.name);
        if (b.type === 'tool_result') lastToolResult = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
      }
    }
    const has = (n) => tools.some((t) => t.name === n);
    const inTok = approxTokens(system + messages.map(textOf).join(''));
    const reply = (content, stopReason = 'end_turn') => {
      // Behave like a real model with a small max_tokens: cut the answer off and say so.
      const only = content.length === 1 && content[0].type === 'text' ? content[0].text : null;
      if (only !== null && approxTokens(only) > maxTokens) {
        content = [{ type: 'text', text: only.slice(0, maxTokens * 4) }];
        stopReason = 'max_tokens';
      }
      return { content, stopReason, usage: { input: inTok, output: approxTokens(JSON.stringify(content)) } };
    };

    // 1) tool use: calculator
    const arith = /(\(?\d[\d\s.]*(?:[-+*/^%]\s*\(?\d[\d\s.()]*)+\)?)/.exec(userText);
    if (has('calculator') && !used.has('calculator') && arith) {
      return reply([
        { type: 'text', text: 'I need to compute this precisely, so I will use the calculator.' },
        { type: 'tool_use', id: uid('tu'), name: 'calculator', input: { expression: arith[1].trim() } },
      ], 'tool_use');
    }
    // 2) tool use: write_file
    const save = /save (?:it |this |the \w+ )?(?:to|as) ([\w./-]+)/i.exec(system + '\n' + userText);
    if (has('write_file') && !used.has('write_file') && save) {
      const body = `# Report\n\n${lastToolResult ? `Result: ${lastToolResult}\n\n` : ''}Task: ${userText.slice(0, 400)}\n`;
      return reply([
        { type: 'text', text: `Saving the report to ${save[1]}.` },
        { type: 'tool_use', id: uid('tu'), name: 'write_file', input: { path: save[1], content: body } },
      ], 'tool_use');
    }
    // 2a) knowledge base: search once with the task, then answer citing the first passage.
    if (has('knowledge_search') && !used.has('knowledge_search')) {
      return reply([
        { type: 'text', text: 'Let me check the knowledge base first.' },
        { type: 'tool_use', id: uid('tu'), name: 'knowledge_search', input: { query: userText.trim().slice(0, 300) } },
      ], 'tool_use');
    }
    // 2b) MCP tools: call each granted one once, in order, filling text fields with the task
    //     (lets the "MCP tools demo" example run offline against examples/mcp/demo-server.mjs).
    const nextMcp = tools.find((t) => t.name.startsWith('mcp__') && !used.has(t.name));
    if (nextMcp) {
      const input = {};
      for (const [k, s] of Object.entries(nextMcp.input_schema?.properties || {})) {
        if (s?.type === 'string') input[k] = userText.trim().slice(0, 500);
        else if (s?.type === 'number' || s?.type === 'integer') input[k] = 1;
      }
      return reply([
        { type: 'text', text: `Using ${nextMcp.name}.` },
        { type: 'tool_use', id: uid('tu'), name: nextMcp.name, input },
      ], 'tool_use');
    }
    // 3) classifier / judge behaviours
    if (/answer with exactly (yes|"yes")/i.test(system)) {
      const sum = [...userText].reduce((a, c) => a + c.charCodeAt(0), 0);
      return reply([{ type: 'text', text: sum % 2 === 0 ? 'YES' : 'NO' }]);
    }
    if (/SCORE:\s*<?\s*1\s*-\s*10/i.test(system)) {
      const revised = /\(revised\)|revision/i.test(userText);
      // An unrevised draft is always rejected (5-6); a revised one passes. Lets the loop demo run offline.
      const n = revised ? 8 : 5 + ([...userText].reduce((a, c) => a + c.charCodeAt(0), 0) % 2);
      return reply([{
        type: 'text',
        text: `SCORE: ${n}\nFeedback: ${revised ? 'Clear, well structured and addresses earlier concerns.' : 'Needs concrete examples and a tighter conclusion.'}`,
      }]);
    }
    // 4) generic persona answer
    const persona = (system.split(/[.\n]/)[0] || 'Assistant').trim().slice(0, 90) || 'Assistant';
    const words = [...new Set((userText.toLowerCase().match(/[a-z]{6,}/g) || []))].sort((a, b) => b.length - a.length).slice(0, 3);
    const focus = words.length ? words.join(', ') : 'the request';
    const task = userText.replace(/\s+/g, ' ').trim().slice(0, 140);
    const revisedTag = /revis/i.test(system) || /Feedback:/.test(userText) ? ' (revised)' : '';
    const tool = lastToolResult ? `\n\nTool result used: ${lastToolResult.slice(0, 200)}` : '';
    // Auto-retrieved passages arrive in the system prompt; cite the first one like a real model would.
    const kb = /# Knowledge base\n[\s\S]*?\[(S\d+)\]/.exec(system) || /\[(S\d+)\]/.exec(lastToolResult);
    const cite = kb ? `\n• Sources: grounded in the knowledge base [${kb[1]}]` : '';
    const text =
      `[${model}] ${persona}${revisedTag}\n\n` +
      `Task: "${task}${userText.length > 140 ? '…' : ''}"\n\n` +
      `• Focus areas: ${focus}\n• Approach: break it down, apply the role instructions, hand off a concise result\n• Outcome: simulated response — switch this agent to a Claude model for real output` +
      cite + tool;
    return reply([{ type: 'text', text }]);
  },
};

// ---------------------------------------------------------------- anthropic
const anthropicProvider = {
  id: 'anthropic',
  label: 'Anthropic',
  available: () => !!process.env.ANTHROPIC_API_KEY,
  async complete({ model, system, messages, tools = [], temperature, maxTokens = 2048, signal }) {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('ANTHROPIC_API_KEY is not set on the server');
    const body = {
      model,
      max_tokens: maxTokens,
      messages,
      ...(system ? { system } : {}),
      ...(tools.length ? { tools: tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })) } : {}),
      // Only send temperature when the user set one explicitly (some models reject/ignore it).
      ...(typeof temperature === 'number' ? { temperature } : {}),
    };
    const base = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
      });
      if ((res.status === 429 || res.status === 529 || res.status >= 500) && attempt < 3) {
        await sleep(800 * 2 ** attempt, signal);
        continue;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${json?.error?.message || res.statusText}`);
      return {
        content: json.content || [],
        stopReason: json.stop_reason,
        usage: { input: json.usage?.input_tokens ?? 0, output: json.usage?.output_tokens ?? 0 },
      };
    }
  },
};

const providers = [mockProvider, anthropicProvider];

export const MODELS = [
  { id: 'mock/simulator', label: 'Simulator (offline)', provider: 'mock' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', provider: 'anthropic' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'anthropic' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'anthropic' },
];

export function providerFor(modelId) {
  const id = String(modelId || '');
  if (id.startsWith('mock')) return mockProvider;
  if (id.startsWith('claude')) return anthropicProvider;
  return null;
}

export function modelAvailable(modelId) {
  const p = providerFor(modelId);
  return !!p && p.available();
}

export function listModels() {
  return MODELS.map((m) => ({ ...m, available: modelAvailable(m.id) }));
}

export function providerStatus() {
  return providers.map((p) => ({ id: p.id, label: p.label, available: p.available() }));
}
