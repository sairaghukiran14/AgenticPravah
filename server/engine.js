// Workflow execution engine.
//
// A run walks the DAG: a node becomes ready when every incoming edge is resolved.
// Edges are "active" (source finished and, for conditions, this branch was taken)
// or "inactive". A ready node with at least one active edge runs; one with none is
// skipped and the skip propagates. Independent branches run in parallel.
//
// Everything that happens is emitted as a trace event (see `emit`).
import { formatSources } from './rag.js';
import { evaluate, parse, CONDITION_FUNCTIONS } from '../shared/expr.js';
import { validateWorkflow, uid, loopBody, loopLimit, reachable } from '../shared/graph.js';
import { buildScope, renderTemplate, nodeSlugs } from '../shared/scope.js';
import { Memory, keyAllowed } from './memory.js';
import { PermissionError } from './tools.js';
import { providerFor, modelAvailable } from './providers.js';

const DEFAULT_MAX_TOOL_CALLS = 8;
const DEFAULT_MAX_NODE_RUNS = 500; // run-wide guard against runaway (nested) loops
const EVENT_TEXT_LIMIT = 8000;
// Tool output handed back to the model is capped so one large file/page can't blow the context or the bill.
export const TOOL_RESULT_LIMIT = 16_000;

/** Thrown when the run's token budget is used up; stops the whole run whatever onError says. */
export class BudgetError extends Error {}

const clip = (s, n = EVENT_TEXT_LIMIT) => {
  const t = typeof s === 'string' ? s : JSON.stringify(s);
  return t.length > n ? t.slice(0, n) + `… [+${t.length - n} chars]` : t;
};
const splitList = (s) => String(s || '').split(/[\s,]+/).filter(Boolean);
const isAbort = (e, signal) => signal?.aborted || e?.name === 'AbortError';

export class Run {
  /**
   * @param {object} o
   * @param {object} o.workflow
   * @param {string} o.input
   * @param {Map} o.tools          tool registry (see tools.js)
   * @param {string} o.workspaceDir
   * @param {object} [o.initialMemory]
   * @param {number} [o.approvalTimeoutMs]
   * @param {object} [o.providers]  override provider lookup (tests)
   * @param {string} [o.userId]     account that owns the run (SaaS); passed to tools
   * @param {(c: {model: string, usage: {input: number, output: number}, kind?: string}) => Promise<{mc: number, exhausted: boolean}>} [o.meter]
   *        charges the account after every model / embedding call; `exhausted` stops the run
   * @param {object} [o.services]   extra capabilities handed to tools via ctx (e.g. { rag })
   */
  constructor(o) {
    this.id = o.id || uid('run');
    this.workflow = structuredClone(o.workflow);
    this.input = o.input ?? '';
    this.tools = o.tools;
    this.workspaceDir = o.workspaceDir;
    this.userId = o.userId || null;
    this.userRole = o.userRole || null;
    this.meter = o.meter || null;
    this.services = o.services || {};
    this.creditsMc = 0; // millicredits charged so far (SaaS metering)
    this.getProvider = o.providerFor || providerFor;
    this.isModelAvailable = o.modelAvailable || modelAvailable;
    this.approvalTimeoutMs = o.approvalTimeoutMs ?? 10 * 60_000;
    this.memory = new Memory(o.initialMemory);
    this.events = [];
    this.listeners = new Set();
    this.status = 'pending'; // pending | running | completed | failed | cancelled (| interrupted, set by recovery)
    this.nodeStates = {};
    this.outputs = [];
    this.usage = { input: 0, output: 0 }; // live: updated after every model call
    this.warnings = []; // non-fatal problems worth surfacing (e.g. truncated answers)
    this.approvals = new Map();
    this.controller = new AbortController();
    this.error = null;
    this.startedAt = null;
    this.endedAt = null;
    this.slugs = nodeSlugs(this.workflow);
    this.loopCounts = new Map(); // loop edge id -> iterations taken
    this.loopCarry = new Map(); // loop edge id -> text carried back to the loop target
    this.nodeRuns = 0;
    this.done = new Promise((r) => { this._resolveDone = r; });
  }

  // ------------------------------------------------------------ events
  emit(type, nodeId, data = {}) {
    const node = nodeId ? this.workflow.nodes.find((n) => n.id === nodeId) : null;
    const ev = {
      seq: this.events.length,
      type,
      t: this.startedAt ? Date.now() - this.startedAt : 0,
      ts: new Date().toISOString(),
      ...(node ? { nodeId, nodeName: node.name, nodeType: node.type } : {}),
      data,
    };
    this.events.push(ev);
    for (const l of this.listeners) { try { l(ev); } catch { /* listener errors must not break the run */ } }
    return ev;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ------------------------------------------------------------ control
  cancel(reason = 'Cancelled by user') {
    if (this.status !== 'running' && this.status !== 'pending') return;
    this.cancelled = true;
    this.cancelReason = reason;
    this.controller.abort(new Error(reason));
    for (const id of [...this.approvals.keys()]) this.resolveApproval(id, false, 'run cancelled');
  }

  resolveApproval(approvalId, approved, reason) {
    const a = this.approvals.get(approvalId);
    if (!a) return false;
    clearTimeout(a.timer);
    this.approvals.delete(approvalId);
    this.emit('approval.resolved', a.nodeId, { approvalId, tool: a.tool, approved: !!approved, reason: reason || (approved ? 'approved by user' : 'denied by user') });
    a.resolve(!!approved);
    return true;
  }

  pendingApprovals() {
    return [...this.approvals.values()].map(({ id, nodeId, tool, input }) => ({ approvalId: id, nodeId, tool, input }));
  }

  requestApproval(node, use) {
    const approvalId = uid('apr');
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.resolveApproval(approvalId, false, 'approval timed out'), this.approvalTimeoutMs);
      this.approvals.set(approvalId, { id: approvalId, nodeId: node.id, tool: use.name, input: use.input, resolve, timer });
      this.emit('approval.requested', node.id, { approvalId, tool: use.name, input: use.input });
    });
  }

  // ------------------------------------------------------------ main loop
  async start() {
    this.startedAt = Date.now();
    this.status = 'running';
    const wf = this.workflow;
    this.emit('run.start', null, { workflowId: wf.id, name: wf.name, input: clip(this.input) });

    const report = validateWorkflow(wf);
    if (report.errors.length) {
      return this.finish('failed', `Invalid workflow: ${report.errors.map((e) => e.message).join('; ')}`);
    }
    const init = this.memory.toJSON();
    if (Object.keys(init).length) this.emit('memory.init', null, { entries: init });

    for (const n of wf.nodes) this.nodeStates[n.id] = { status: 'pending' };
    const inEdges = new Map(wf.nodes.map((n) => [n.id, wf.edges.filter((e) => e.to === n.id)]));
    const outEdges = new Map(wf.nodes.map((n) => [n.id, wf.edges.filter((e) => e.from === n.id)]));
    // Loop edges never block readiness: they start inactive and turn active only when taken.
    const edgeState = new Map(wf.edges.map((e) => [e.id, e.loop ? 'inactive' : 'unresolved']));
    const maxParallel = Math.max(1, Number(wf.settings?.maxParallel) || 4);
    const onError = wf.settings?.onError === 'continue' ? 'continue' : 'stop';
    const inflight = new Set();
    let aborted = false;

    const resolveOutgoing = (node, branch) => {
      const st = this.nodeStates[node.id];
      for (const e of outEdges.get(node.id)) {
        if (e.loop) continue; // loop edges are handled by afterNode()
        let active = st.status === 'done';
        if (active && node.type === 'condition') active = (e.fromPort || 'true') === branch;
        edgeState.set(e.id, active ? 'active' : 'inactive');
      }
    };

    // Decide what a finished node does to its outgoing edges, including taking a loop.
    const afterNode = (node, branch) => {
      const st = this.nodeStates[node.id];
      const loopEdge = node.type === 'condition' ? outEdges.get(node.id).find((e) => e.loop && (e.fromPort || 'true') === branch) : null;
      if (loopEdge) {
        const used = this.loopCounts.get(loopEdge.id) || 0;
        const max = loopLimit(loopEdge);
        if (used < max) {
          this.loopBack(node, loopEdge, used + 1, max, edgeState);
          return;
        }
        const forced = branch === 'true' ? 'false' : 'true';
        this.emit('loop.exhausted', node.id, { edgeId: loopEdge.id, max, forced });
        st.branch = branch = forced;
      }
      resolveOutgoing(node, branch);
    };

    return new Promise((resolve) => {
      const tick = () => {
        if (aborted) { if (!inflight.size) resolve(); return; }
        let changed;
        do {
          changed = false;
          for (const node of wf.nodes) {
            const st = this.nodeStates[node.id];
            if (st.status !== 'pending') continue;
            const ins = inEdges.get(node.id);
            if (ins.some((e) => edgeState.get(e.id) === 'unresolved')) continue;
            const active = ins.filter((e) => edgeState.get(e.id) === 'active');
            if (ins.length && !active.length) {
              st.status = 'skipped';
              this.emit('node.skip', node.id, { reason: 'no active incoming edge' });
              resolveOutgoing(node);
              changed = true;
              continue;
            }
            if (inflight.size >= maxParallel) continue;
            st.status = 'running';
            const p = this.executeNode(node, active)
              .then(
                (branch) => afterNode(node, branch),
                (err) => {
                  if (this.cancelled || isAbort(err, this.controller.signal)) {
                    st.status = 'cancelled';
                    aborted = true;
                    return;
                  }
                  st.status = 'error';
                  st.error = err.message;
                  this.emit('node.error', node.id, { error: err.message });
                  if (onError === 'continue') resolveOutgoing(node);
                  else { aborted = true; this.error = this.error || `${node.name}: ${err.message}`; this.controller.abort(err); }
                },
              )
              .finally(() => { inflight.delete(p); tick(); });
            inflight.add(p);
            changed = true;
          }
        } while (changed);
        if (!inflight.size) resolve();
      };
      tick();
    }).then(() => {
      for (const n of wf.nodes) {
        const st = this.nodeStates[n.id];
        if (st.status === 'pending') { st.status = 'skipped'; this.emit('node.skip', n.id, { reason: aborted ? 'run stopped' : 'unreachable' }); }
      }
      if (this.cancelled) return this.finish('cancelled', this.cancelReason);
      if (this.error) return this.finish('failed', this.error);
      return this.finish('completed');
    });
  }

  /** Re-arm the loop body (target ... condition) and everything downstream of the condition, then re-run. */
  loopBack(cond, edge, iteration, max, edgeState) {
    const wf = this.workflow;
    const target = wf.nodes.find((n) => n.id === edge.to);
    const reset = new Set([...loopBody(wf, edge), ...reachable(wf, cond.id)]);
    this.loopCounts.set(edge.id, iteration);
    this.loopCarry.set(edge.id, this.nodeStates[cond.id].output ?? '');
    this.emit('loop.iteration', cond.id, {
      edgeId: edge.id, iteration, max, target: target.name, targetId: target.id,
      resetIds: [...reset],
    });
    for (const id of reset) {
      const prev = this.nodeStates[id];
      this.nodeStates[id] = { status: 'pending', iterations: prev.iterations || 0 };
    }
    for (const e of wf.edges) {
      if (e.loop || !reset.has(e.from)) continue;
      edgeState.set(e.id, 'unresolved');
    }
    edgeState.set(edge.id, 'active');
  }

  finish(status, error = null) {
    // With onError="continue" a run can "complete" even though nodes failed. If nothing
    // reached an Output node, that is a failure from the user's point of view.
    const failed = Object.entries(this.nodeStates).filter(([, s]) => s.status === 'error');
    if (status === 'completed' && failed.length && !this.outputs.length) {
      status = 'failed';
      const [id, s] = failed[0];
      const name = this.workflow.nodes.find((n) => n.id === id)?.name;
      error = `${name}: ${s.error}${failed.length > 1 ? ` (+${failed.length - 1} more failed node${failed.length > 2 ? 's' : ''})` : ''}`;
    }
    this.status = status;
    this.error = error;
    this.endedAt = Date.now();
    let finalOutput = this.outputs.length
      ? this.outputs.map((o) => o.text).join('\n\n---\n\n')
      : null;
    if (finalOutput === null && status === 'completed') {
      // No Output node reached: fall back to the last node that finished.
      const last = [...this.events].reverse().find((e) => e.type === 'node.end' && e.nodeType !== 'condition');
      finalOutput = last ? this.nodeStates[last.nodeId]?.output ?? '' : '';
    }
    this.finalOutput = finalOutput ?? '';
    this.emit('run.end', null, {
      status, error, durationMs: this.endedAt - this.startedAt, usage: this.usage,
      ...(this.meter ? { creditsMc: this.creditsMc } : {}),
      ...(this.warnings.length ? { warnings: this.warnings } : {}),
      outputs: this.outputs.map((o) => ({ nodeId: o.nodeId, name: o.name, text: clip(o.text, 20000) })),
      finalOutput: clip(this.finalOutput, 20000),
    });
    this._resolveDone(this);
    return this;
  }

  // ------------------------------------------------------------ node execution
  async executeNode(node, activeEdges) {
    const st = this.nodeStates[node.id];
    const startedAt = Date.now();
    st.startedAt = startedAt - this.startedAt;
    st.iterations = (st.iterations || 0) + 1;
    const maxRuns = Number(this.workflow.settings?.maxNodeRuns) || DEFAULT_MAX_NODE_RUNS;
    if (++this.nodeRuns > maxRuns) throw new Error(`Run exceeded ${maxRuns} node executions (runaway loop?)`);
    this.emit('node.start', node.id, { type: node.type, iteration: st.iterations });
    this.controller.signal.throwIfAborted();

    const upstream = activeEdges.map((e) => {
      const src = this.workflow.nodes.find((n) => n.id === e.from);
      // a loop edge carries the condition's text from the previous pass (its own state was reset)
      const output = e.loop ? this.loopCarry.get(e.id) ?? '' : this.nodeStates[src.id].output ?? '';
      return { id: src.id, name: src.name, output };
    });
    const scope = buildScope({
      wf: this.workflow, nodeStates: this.nodeStates, memory: this.memory.values(), input: this.input, upstream,
    });

    let output = '';
    let branch;
    let truncated = false;
    let usage = { input: 0, output: 0 };

    switch (node.type) {
      case 'input':
        output = this.input || node.config?.defaultInput || '';
        break;
      case 'output': {
        output = renderTemplate(node.config?.template || '{{inputs}}', scope);
        this.outputs.push({ nodeId: node.id, name: node.name, text: output });
        break;
      }
      case 'condition': {
        const r = await this.runCondition(node, scope);
        branch = r.result ? 'true' : 'false';
        output = scope.prev; // pass-through so downstream nodes keep the context
        usage = r.usage;
        break;
      }
      case 'agent': {
        const r = await this.runAgent(node, scope);
        output = r.text;
        usage = r.usage;
        truncated = r.truncated;
        break;
      }
      default:
        throw new Error(`Unknown node type "${node.type}"`);
    }

    st.status = 'done';
    st.output = output;
    st.branch = branch;
    st.durationMs = Date.now() - startedAt;
    st.usage = usage;
    if (truncated) st.truncated = true;
    this.emit('node.end', node.id, { output: clip(output, 20000), durationMs: st.durationMs, usage, ...(branch ? { branch } : {}), ...(truncated ? { truncated: true } : {}) });
    return branch;
  }

  async runCondition(node, scope) {
    const cfg = node.config || {};
    const usage = { input: 0, output: 0 };
    if ((cfg.mode || 'expression') === 'expression') {
      const result = !!evaluate(parse(cfg.expression || ''), scope, CONDITION_FUNCTIONS);
      this.emit('condition.eval', node.id, { mode: 'expression', expression: cfg.expression, result });
      return { result, usage };
    }
    const model = cfg.model || 'mock/simulator';
    const system = 'You are a strict classifier. Answer with exactly YES or NO and nothing else.';
    const user = `${renderTemplate(cfg.question, scope)}\n\n---\n${scope.prev}`;
    const resp = await this.callModel(node, { model, system, messages: [{ role: 'user', content: [{ type: 'text', text: user }] }], tools: [], maxTokens: 16 });
    usage.input += resp.usage.input; usage.output += resp.usage.output;
    const text = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    const result = /^\W*yes\b/i.test(text);
    this.emit('condition.eval', node.id, { mode: 'llm', question: cfg.question, answer: clip(text, 200), result });
    return { result, usage };
  }

  /** One provider call with request/response trace events. */
  async callModel(node, { model, system, messages, tools, temperature, maxTokens }) {
    const provider = this.getProvider(model);
    if (!provider) throw new Error(`No provider for model "${model}"`);
    if (!provider.available()) throw new Error(`Provider "${provider.label}" is not configured (model ${model}). Set ANTHROPIC_API_KEY on the server or pick the Simulator.`);
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    this.emit('llm.request', node.id, {
      model,
      system: clip(system || '', 4000),
      lastMessage: clip(JSON.stringify(lastUser?.content ?? ''), 4000),
      messageCount: messages.length,
      tools: tools.map((t) => t.name),
    });
    const t0 = Date.now();
    const resp = await provider.complete({ model, system, messages, tools, temperature, maxTokens, signal: this.controller.signal });
    this.usage.input += resp.usage.input;
    this.usage.output += resp.usage.output;
    this.emit('llm.response', node.id, {
      model,
      ms: Date.now() - t0,
      usage: resp.usage,
      stopReason: resp.stopReason,
      text: clip(resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), 4000),
      toolCalls: resp.content.filter((b) => b.type === 'tool_use').map((b) => ({ name: b.name, input: b.input })),
    });
    await this.chargeCredits(node, { model, usage: resp.usage });
    this.checkBudget(node);
    return resp;
  }

  /** SaaS metering: charge the account for a call that just happened; stop the run when credits run out. */
  async chargeCredits(node, { model, usage, kind = 'llm' }) {
    if (!this.meter) return;
    const r = await this.meter({ model, usage, kind });
    this.creditsMc += r.mc || 0;
    if (!r.exhausted) return;
    const msg = 'Out of credits: this run was stopped. Buy credits to continue.';
    if (!this.budgetExceeded) {
      this.budgetExceeded = true;
      this.error = msg;
      this.emit('credits.exhausted', node?.id ?? null, { creditsMc: this.creditsMc, balanceMc: r.balanceMc });
      this.controller.abort(new BudgetError(msg));
    }
    throw new BudgetError(msg);
  }

  /** Per-run token budget (settings.maxRunTokens; 0 / empty = unlimited). Exceeding it stops the run. */
  checkBudget(node) {
    const budget = Number(this.workflow.settings?.maxRunTokens) || 0;
    const used = this.usage.input + this.usage.output;
    if (!budget || used <= budget) return;
    const msg = `Token budget exceeded: ${used.toLocaleString('en-US')} of ${budget.toLocaleString('en-US')} tokens used`;
    if (!this.budgetExceeded) {
      this.budgetExceeded = true;
      this.error = msg;
      this.emit('budget.exceeded', node.id, { used, budget });
      this.controller.abort(new BudgetError(msg)); // stops every in-flight node, whatever onError says
    }
    throw new BudgetError(msg);
  }

  warn(node, kind, message) {
    const w = { nodeId: node.id, nodeName: node.name, kind, message };
    this.warnings.push(w);
    return w;
  }

  async runAgent(node, scope) {
    const cfg = node.config || {};
    const perms = cfg.permissions || {};
    const memCfg = cfg.memory || {};

    // ---- system prompt + shared-memory context
    let system = renderTemplate(cfg.systemPrompt || '', scope);
    const readPatterns = memCfg.reads || '';
    if (readPatterns.trim()) {
      const keys = this.memory.keys().filter((k) => keyAllowed(readPatterns, k));
      if (keys.length) {
        this.emit('memory.read', node.id, { keys, via: 'context' });
        system += '\n\n# Shared memory\nThe following values were written by other agents in this workflow.\n' +
          keys.map((k) => `\n## ${k}\n${String(this.memory.get(k)).slice(0, 6000)}`).join('\n');
      }
    }
    const userText = renderTemplate(cfg.prompt || '{{inputs}}', {
      ...scope, memory: this.memory.values(),
    }) || scope.input || '(no input)';

    // ---- knowledge base (RAG): retrieve before the first model call, cite as [S1]…
    const kb = cfg.knowledge || {};
    if (kb.autoRetrieve && String(kb.collections || '').trim()) {
      const rag = this.services.rag;
      if (!rag) {
        this.warn(node, 'knowledge-unavailable', 'Knowledge retrieval is not available on this server; the agent ran without it.');
      } else {
        const collections = String(kb.collections).split(',').map((x) => x.trim()).filter(Boolean);
        const query = String(scope.input || userText).slice(0, 2000);
        const result = await rag.search(query, { collections, k: Number(kb.k) || 5, charge: (c) => this.chargeCredits(node, c) });
        this.emit('rag.retrieve', node.id, {
          query: clip(query, 300), via: 'auto', ms: result.ms,
          sources: result.sources.map(({ ref, title, heading, score, documentId }) => ({ ref, title, heading, score, documentId })),
        });
        if (result.sources.length) system += `\n\n# Knowledge base\n${formatSources(result)}`;
      }
    }

    // ---- granted tools
    const grants = (cfg.tools || []).filter((g) => this.tools.has(g.name));
    for (const g of cfg.tools || []) {
      if (this.tools.has(g.name)) continue;
      // e.g. an MCP server that is down or no longer offers the tool: say so instead of silently dropping it
      const reason = g.name.startsWith('mcp__') ? 'its MCP server is not connected or no longer offers it' : 'no such tool';
      this.emit('tool.unavailable', node.id, { tool: g.name, reason });
      this.warn(node, 'tool-unavailable', `Granted tool "${g.name}" is not available (${reason}); the agent ran without it.`);
    }
    const toolDefs = grants.map((g) => this.tools.get(g.name));
    const maxCalls = Math.max(0, Number(perms.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS));
    const messages = [{ role: 'user', content: [{ type: 'text', text: userText }] }];
    const usage = { input: 0, output: 0 };
    const maxTokens = Number(cfg.maxTokens) || 2048;
    const onTruncation = this.workflow.settings?.onTruncation === 'fail' ? 'fail' : 'warn';
    let calls = 0;
    let text = '';
    let truncated = false;

    for (let turn = 0; ; turn++) {
      this.controller.signal.throwIfAborted();
      const resp = await this.callModel(node, {
        model: cfg.model, system, messages, tools: toolDefs,
        temperature: typeof cfg.temperature === 'number' ? cfg.temperature : undefined,
        maxTokens,
      });
      usage.input += resp.usage.input; usage.output += resp.usage.output;
      const t = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      if (t) text = t;
      const uses = resp.content.filter((b) => b.type === 'tool_use');

      if (resp.stopReason === 'max_tokens') {
        // The model was cut off mid-answer. A tool call cut off mid-way may have incomplete input, so it is
        // never executed; the (partial) text becomes the output, with a warning — or the node fails.
        const message = `${uses.length ? 'A tool call' : 'The answer'} was cut off at the ${maxTokens}-token limit. Raise “Max tokens” on this agent.`;
        this.emit('llm.truncated', node.id, { maxTokens, droppedToolCalls: uses.map((u) => u.name), policy: onTruncation });
        if (onTruncation === 'fail') throw new Error(message);
        this.warn(node, 'truncated', message);
        truncated = true;
        text = text || '(no output: cut off at the token limit)';
        break;
      }
      messages.push({ role: 'assistant', content: resp.content });
      if (!uses.length) break;

      const results = [];
      for (const use of uses) {
        calls++;
        results.push(await this.callTool(node, { grants, perms, use, overBudget: calls > maxCalls, maxCalls }));
      }
      messages.push({ role: 'user', content: results });
      if (turn >= maxCalls + 2) { text = text || '(stopped: tool loop limit reached)'; break; }
    }

    // ---- write output into shared memory
    if (memCfg.writeKey && memCfg.writeKey.trim()) {
      const entry = this.memory.set(memCfg.writeKey.trim(), text, { by: node.name, mode: memCfg.writeMode === 'append' ? 'append' : 'replace' });
      this.emit('memory.write', node.id, { key: memCfg.writeKey.trim(), value: clip(entry.value, 6000), version: entry.version, mode: memCfg.writeMode || 'replace', via: 'output' });
    }
    return { text, usage, truncated };
  }

  async callTool(node, { grants, perms, use, overBudget, maxCalls }) {
    const deny = (reason, kind = 'permission') => {
      this.emit('permission.denied', node.id, { tool: use.name, reason, kind });
      return { type: 'tool_result', tool_use_id: use.id, is_error: true, content: `Permission denied: ${reason}` };
    };
    const tool = this.tools.get(use.name);
    const grant = grants.find((g) => g.name === use.name);
    if (!tool || !grant) return deny(`tool "${use.name}" is not granted to this agent`);
    if (overBudget) return deny(`tool-call budget of ${maxCalls} exhausted`, 'budget');
    if (grant.approval || tool.requireApproval) { // requireApproval: set by the operator (mcp.json), not the workflow
      const ok = await this.requestApproval(node, use);
      if (!ok) return deny('a human reviewer rejected this call', 'approval');
    }
    this.emit('tool.call', node.id, { tool: use.name, input: use.input, callId: use.id, risk: tool.risk });
    const t0 = Date.now();
    try {
      const out = await tool.run(use.input || {}, {
        permissions: perms,
        memory: this.memory,
        signal: this.controller.signal,
        nodeId: node.id,
        workspaceDir: this.workspaceDir,
        userId: this.userId,
        userRole: this.userRole,
        services: this.services,
        // tools that call paid services (embeddings, reranking) report usage here
        charge: (c) => this.chargeCredits(node, c),
        emit: (type, data) => this.emit(type, node.id, data),
        onMemoryRead: (keys) => this.emit('memory.read', node.id, { keys, via: 'tool' }),
        writeMemory: (key, value, mode) => {
          const entry = this.memory.set(key, value, { by: node.name, mode });
          this.emit('memory.write', node.id, { key, value: clip(entry.value, 6000), version: entry.version, mode, via: 'tool' });
          return entry;
        },
      });
      const s = typeof out === 'string' ? out : JSON.stringify(out);
      const over = s.length - TOOL_RESULT_LIMIT;
      this.emit('tool.result', node.id, { tool: use.name, ok: true, output: clip(s, 4000), ms: Date.now() - t0, callId: use.id, ...(over > 0 ? { chars: s.length, clippedForModel: over } : {}) });
      const content = over > 0
        ? `${s.slice(0, TOOL_RESULT_LIMIT)}\n…[${over} more characters not shown. Ask for a smaller range or a more specific query.]`
        : s;
      return { type: 'tool_result', tool_use_id: use.id, content };
    } catch (e) {
      if (isAbort(e, this.controller.signal)) throw e;
      if (e instanceof PermissionError) return deny(e.message);
      this.emit('tool.result', node.id, { tool: use.name, ok: false, error: e.message, ms: Date.now() - t0, callId: use.id });
      return { type: 'tool_result', tool_use_id: use.id, is_error: true, content: `Error: ${e.message}` };
    }
  }

  // ------------------------------------------------------------ snapshot
  toRecord() {
    return {
      id: this.id,
      workflowId: this.workflow.id,
      workflowName: this.workflow.name,
      status: this.status,
      error: this.error,
      input: this.input,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      durationMs: this.endedAt ? this.endedAt - this.startedAt : null,
      usage: this.usage,
      ...(this.meter ? { creditsMc: this.creditsMc } : {}),
      warnings: this.warnings,
      finalOutput: this.finalOutput ?? null,
      outputs: this.outputs,
      memory: this.memory.toJSON(),
      nodeStates: this.nodeStates,
      workflow: this.workflow,
      events: this.events,
    };
  }

  summary() {
    const { events, workflow, nodeStates, memory, ...rest } = this.toRecord();
    return { ...rest, outputs: undefined, finalOutput: (rest.finalOutput || '').slice(0, 200), nodeCount: this.workflow.nodes.length };
  }
}
