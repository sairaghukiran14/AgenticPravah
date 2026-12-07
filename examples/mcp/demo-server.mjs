#!/usr/bin/env node
// A tiny MCP server over stdio (zero dependencies) to try Pravah's MCP support offline.
// Register it in mcp.json:  { "mcpServers": { "demo": { "command": "node", "args": ["examples/mcp/demo-server.mjs"] } } }
//
// Tools:
//   text_stats  (read-only)  words / sentences / reading time of a text
//   notes_add   (writes)     append a note to this server's in-memory notebook
//   notes_list  (read-only)  list the notes added so far
// With DEMO_TEST_TOOLS=1 it also exposes tools used by Pravah's tests: fail, sleep, big, env.
import readline from 'node:readline';

// Notes are kept per account: Pravah sends the caller's account id in _meta, so accounts never see each other's notes.
const notebooks = new Map();
const notesFor = (account) => (notebooks.get(account) || notebooks.set(account, []).get(account));
const TOOLS = [
  {
    name: 'text_stats', title: 'Text statistics',
    description: 'Count words, sentences and characters in a text and estimate reading time.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: ({ text = '' }) => {
      const words = (text.match(/\S+/g) || []).length;
      const sentences = (text.match(/[^.!?]+[.!?]+/g) || []).length || (words ? 1 : 0);
      return `words: ${words}\nsentences: ${sentences}\ncharacters: ${text.length}\nreading time: ${Math.max(1, Math.round(words / 230))} min`;
    },
  },
  {
    name: 'notes_add', title: 'Add a note',
    description: 'Append a note to the notebook kept by this MCP server.',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: ({ note }, account) => { const notes = notesFor(account); notes.push(String(note)); return `Saved note #${notes.length}`; },
  },
  {
    name: 'notes_list', title: 'List notes',
    description: 'List every note added to the notebook so far.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (_args, account) => { const notes = notesFor(account); return notes.length ? notes.map((n, i) => `${i + 1}. ${n}`).join('\n') : '(no notes yet)'; },
  },
];

if (process.env.DEMO_TEST_TOOLS === '1') {
  TOOLS.push(
    { name: 'fail', description: 'Always reports a tool error.', inputSchema: { type: 'object', properties: {} }, run: () => { throw new Error('this tool always fails'); } },
    { name: 'sleep', description: 'Wait ms milliseconds.', inputSchema: { type: 'object', properties: { ms: { type: 'number' } } }, annotations: { readOnlyHint: true },
      run: ({ ms = 1000 }) => new Promise((r) => setTimeout(() => r(`slept ${ms}ms`), ms)) },
    { name: 'big', description: 'Return n characters.', inputSchema: { type: 'object', properties: { n: { type: 'number' } } }, annotations: { readOnlyHint: true },
      run: ({ n = 1000 }) => 'y'.repeat(n) },
    { name: 'env', description: 'Report whether a variable is visible to this process.', inputSchema: { type: 'object', properties: { name: { type: 'string' } } }, annotations: { readOnlyHint: true },
      run: ({ name }) => (process.env[name] ? `${name} is set` : `${name} is not set`) },
  );
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications (initialized, cancelled) need no reply
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pravah-demo', version: '1.0.0' } } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
    }
    if (method === 'tools/call') {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
      try {
        const text = await tool.run(params.arguments || {}, String(params._meta?.['pravah/account'] ?? ''));
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      } catch (e) {
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: e.message }], isError: true } });
      }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
});
process.stderr.write('pravah-demo MCP server ready\n');
