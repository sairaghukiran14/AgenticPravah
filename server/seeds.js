// Example workflows. They use the offline Simulator model so everything runs without an API key;
// switch agents to a Claude model for real output. applySeeds() adds new examples to existing
// installs too (see the end of this file); a seed id, once offered, is never written again.
import fs from 'node:fs/promises';
import path from 'node:path';

const SIM = 'mock/simulator';

const agent = (id, name, x, y, cfg) => ({
  id, type: 'agent', name, x, y,
  config: {
    model: SIM, systemPrompt: '', prompt: '{{inputs}}', temperature: null, maxTokens: 1024,
    tools: [], permissions: { allowedHosts: '', maxToolCalls: 6, memoryRead: '', memoryWrite: '' },
    memory: { reads: '', writeKey: '', writeMode: 'replace' },
    ...cfg,
  },
});
const edge = (id, from, to, fromPort = 'out') => ({ id, from, to, fromPort });

export const SEED_WORKFLOWS = [
  {
    id: 'wf_research_review',
    name: 'Research → Write → Review loop',
    description: 'Planner, researcher and writer collaborate through shared memory. A critic scores each draft; the gate sends it back to the writer (a loop, up to 3 passes) until it scores 7 or more.',
    settings: { memoryScope: 'run', onError: 'stop', maxParallel: 4 },
    seedMemory: { audience: 'Engineering leaders who are new to AI agents' },
    nodes: [
      { id: 'in', type: 'input', name: 'Topic', x: 40, y: 220, config: { defaultInput: 'Write a short briefing on why multi-agent workflows need observability.' } },
      agent('planner', 'Planner', 320, 220, {
        systemPrompt: 'You are a planning agent. Break the request into a numbered research plan with three steps.',
        memory: { reads: 'audience', writeKey: 'plan', writeMode: 'replace' },
      }),
      agent('researcher', 'Researcher', 620, 80, {
        systemPrompt: 'You are a research agent. Gather key facts for each plan step. Use the calculator for any arithmetic.',
        tools: [{ name: 'calculator', approval: false }, { name: 'memory_get', approval: false }],
        permissions: { allowedHosts: '', maxToolCalls: 4, memoryRead: 'plan,audience', memoryWrite: '' },
        memory: { reads: '', writeKey: 'notes', writeMode: 'replace' },
      }),
      agent('writer', 'Writer', 620, 360, {
        systemPrompt: 'You are a writing agent. Produce a clear, concise briefing for the audience using the plan and notes.',
        prompt: 'Write the briefing.\n\nOriginal request: {{input}}\n\nPlan:\n{{memory.plan}}\n\nEditor notes from the previous pass (empty on the first pass):\n{{memory.feedback}}',
        memory: { reads: 'audience,notes,draft', writeKey: 'draft', writeMode: 'replace' },
      }),
      agent('critic', 'Critic', 920, 220, {
        systemPrompt: 'You are a harsh editor. Reply with "SCORE: <1-10>" on the first line, then two sentences of feedback.',
        prompt: 'Review this draft:\n\n{{memory.draft}}',
        memory: { reads: '', writeKey: 'feedback', writeMode: 'replace' },
      }),
      { id: 'gate', type: 'condition', name: 'Good enough?', x: 1210, y: 200, config: { mode: 'expression', expression: 'num(match(output, "SCORE: *([0-9]+)")) >= 7', question: '', model: SIM } },
      { id: 'out_ok', type: 'output', name: 'Published', x: 1500, y: 200, config: { template: '✅ Approved\n\n{{memory.draft}}\n\nCritic: {{prev}}' } },
    ],
    edges: [
      edge('e1', 'in', 'planner'), edge('e2', 'planner', 'researcher'), edge('e3', 'planner', 'writer'),
      edge('e4', 'researcher', 'writer'), edge('e5', 'writer', 'critic'), edge('e6', 'critic', 'gate'),
      edge('e7', 'gate', 'out_ok', 'true'),
      // the loop: when the gate says "not good enough", go back to the Writer (max 3 extra passes)
      { id: 'e8', from: 'gate', fromPort: 'false', to: 'writer', loop: true, maxIterations: 3 },
    ],
  },
  {
    id: 'wf_perspectives',
    name: 'Parallel perspectives → synthesis',
    description: 'Three agents with different mindsets run in parallel on the same input; a synthesizer merges them.',
    settings: { memoryScope: 'run', onError: 'continue', maxParallel: 4 },
    seedMemory: {},
    nodes: [
      { id: 'in', type: 'input', name: 'Question', x: 40, y: 240, config: { defaultInput: 'Should our team adopt autonomous coding agents for production changes?' } },
      agent('opt', 'Optimist', 340, 60, { systemPrompt: 'You are an optimist. List the strongest upside of the proposal.' }),
      agent('pes', 'Pessimist', 340, 240, { systemPrompt: 'You are a pessimist. List the biggest risks and failure modes.' }),
      agent('pra', 'Pragmatist', 340, 420, { systemPrompt: 'You are a pragmatist. Propose a low-risk way to start and what to measure.' }),
      agent('syn', 'Synthesizer', 660, 240, {
        systemPrompt: 'You synthesize several viewpoints into a balanced recommendation with next steps.',
        memory: { reads: '', writeKey: 'recommendation', writeMode: 'replace' },
      }),
      { id: 'out', type: 'output', name: 'Recommendation', x: 960, y: 240, config: { template: '{{inputs}}' } },
    ],
    edges: [
      edge('e1', 'in', 'opt'), edge('e2', 'in', 'pes'), edge('e3', 'in', 'pra'),
      edge('e4', 'opt', 'syn'), edge('e5', 'pes', 'syn'), edge('e6', 'pra', 'syn'), edge('e7', 'syn', 'out'),
    ],
  },
  {
    id: 'wf_tools_approval',
    name: 'Tools with human approval',
    description: 'An analyst uses the calculator freely but needs your approval before write_file touches the workspace sandbox.',
    settings: { memoryScope: 'run', onError: 'stop', maxParallel: 4 },
    seedMemory: {},
    nodes: [
      { id: 'in', type: 'input', name: 'Task', x: 40, y: 160, config: { defaultInput: 'Compute (1250 * 1.18) + 340 and save the report to report.md' } },
      agent('analyst', 'Analyst', 340, 160, {
        systemPrompt: 'You are a careful financial analyst. Use tools for arithmetic and save reports when asked.',
        tools: [{ name: 'calculator', approval: false }, { name: 'write_file', approval: true }, { name: 'read_file', approval: false }],
        permissions: { allowedHosts: '', maxToolCalls: 5, memoryRead: '', memoryWrite: '' },
      }),
      { id: 'out', type: 'output', name: 'Report', x: 660, y: 160, config: { template: '{{inputs}}' } },
    ],
    edges: [edge('e1', 'in', 'analyst'), edge('e2', 'analyst', 'out')],
  },
  {
    id: 'wf_mcp_demo',
    name: 'MCP tools demo',
    description: 'An agent uses tools from an MCP server: text_stats runs freely, notes_add (a write) asks for your approval. Needs the "demo" server from mcp.example.json — copy it to mcp.json and restart.',
    settings: { memoryScope: 'run', onError: 'stop', maxParallel: 4 },
    seedMemory: {},
    nodes: [
      { id: 'in', type: 'input', name: 'Text', x: 40, y: 160, config: { defaultInput: 'MCP lets an agent use tools from any server. This one counts words and keeps notes. Approve the note to see a write tool pause the run.' } },
      agent('librarian', 'Librarian', 340, 160, {
        systemPrompt: 'You are a librarian. Measure the text with text_stats, file a one-line note about it with notes_add, then list the notes.',
        tools: [{ name: 'mcp__demo__text_stats', approval: false }, { name: 'mcp__demo__notes_add', approval: true }, { name: 'mcp__demo__notes_list', approval: false }],
        permissions: { allowedHosts: '', maxToolCalls: 4, memoryRead: '', memoryWrite: '' },
      }),
      { id: 'out', type: 'output', name: 'Summary', x: 660, y: 160, config: { template: '{{inputs}}' } },
    ],
    edges: [edge('e1', 'in', 'librarian'), edge('e2', 'librarian', 'out')],
  },
];

// Installs from before seed tracking received exactly these; treat them as already offered.
const LEGACY_SEED_IDS = ['wf_research_review', 'wf_perspectives', 'wf_tools_approval'];

/**
 * Write any example workflow this install has not been offered yet. Offered ids are recorded in
 * data/seeds.json, so an example the user deleted is not brought back, and an existing workflow
 * with the same id (the user's edits) is never overwritten. Returns the ids written.
 */
export async function applySeeds(store, seeds = SEED_WORKFLOWS) {
  // Database store (SaaS): offered ids are tracked per user in the seeds_offered table.
  if (store.seedsOffered) {
    const offered = await store.seedsOffered();
    const added = [];
    for (const wf of seeds) {
      if (offered.has(wf.id)) continue;
      if (!(await store.read('workflows', wf.id))) { await store.write('workflows', wf.id, wf); added.push(wf.id); }
      await store.markSeedOffered(wf.id);
    }
    return added;
  }
  const metaFile = path.join(store.dir, 'seeds.json');
  let offered;
  try {
    offered = new Set(JSON.parse(await fs.readFile(metaFile, 'utf8')).offered || []);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const fresh = (await store.list('workflows', { limit: 1 })).length === 0;
    offered = new Set(fresh ? [] : LEGACY_SEED_IDS);
  }
  const added = [];
  for (const wf of seeds) {
    if (offered.has(wf.id)) continue;
    if (!(await store.read('workflows', wf.id))) { await store.write('workflows', wf.id, wf); added.push(wf.id); }
    offered.add(wf.id);
  }
  const tmp = `${metaFile}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ offered: [...offered] }, null, 2));
  await fs.rename(tmp, metaFile);
  return added;
}
