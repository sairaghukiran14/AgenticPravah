// Example workflows created on first start. They use the offline Simulator model so
// everything runs without an API key; switch agents to a Claude model for real output.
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
];
