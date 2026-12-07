// Shape check for workflow JSON (used by the editor and the server; no dependencies).
// validateWorkflow() runs this first: a workflow with shape problems is reported with clear,
// node-specific messages instead of failing somewhere in the middle of a run. Unknown fields are
// ignored (the server drops them when it normalises a workflow).
export const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const NODE_TYPES = ['input', 'agent', 'condition', 'output'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v) => Number.isInteger(v);

/** Returns [{ message, nodeId? }]. Empty means the shape is fine. */
export function checkShape(wf) {
  const out = [];
  if (!isObj(wf)) return [{ message: 'Workflow must be a JSON object' }];
  if (!Array.isArray(wf.nodes) || !Array.isArray(wf.edges)) return [{ message: 'Workflow needs "nodes" and "edges" arrays' }];

  const p = (message, nodeId) => out.push(nodeId ? { message, nodeId } : { message });
  const str = (v, where, nodeId, { max } = {}) => {
    if (v === undefined || v === null) return;
    if (typeof v !== 'string') p(`${where} must be text`, nodeId);
    else if (max && v.length > max) p(`${where} is too long (max ${max} characters)`, nodeId);
  };
  const oneOf = (v, allowed, where, nodeId) => {
    if (v === undefined || v === null || v === '') return;
    if (!allowed.includes(v)) p(`${where} must be one of: ${allowed.join(', ')}`, nodeId);
  };
  const intIn = (v, lo, hi, where, nodeId) => {
    if (v === undefined || v === null || v === '') return;
    if (!isInt(v) || v < lo || v > hi) p(`${where} must be a whole number from ${lo} to ${hi}`, nodeId);
  };

  if (wf.id !== undefined && (typeof wf.id !== 'string' || !ID_RE.test(wf.id))) p('Workflow id must be 1-80 letters, digits, _ or -');
  str(wf.name, 'Workflow name', null, { max: 120 });
  str(wf.description, 'Description', null, { max: 1000 });

  const s = wf.settings;
  if (s !== undefined && !isObj(s)) p('settings must be an object');
  else if (s) {
    oneOf(s.memoryScope, ['run', 'persistent'], 'Memory scope');
    oneOf(s.onError, ['stop', 'continue'], '"When a node fails"');
    oneOf(s.onTruncation, ['warn', 'fail'], '"When an answer is cut off"');
    intIn(s.maxParallel, 1, 64, 'Max parallel nodes');
    intIn(s.maxNodeRuns, 1, 10_000, 'Max node runs');
    if (s.maxRunTokens !== undefined && s.maxRunTokens !== null && s.maxRunTokens !== '' && !(isInt(s.maxRunTokens) && s.maxRunTokens >= 0)) {
      p('Token budget per run must be a whole number (0 = no limit)');
    }
  }
  if (wf.seedMemory !== undefined) {
    if (!isObj(wf.seedMemory)) p('Initial memory must be an object of key → text');
    else for (const [k, v] of Object.entries(wf.seedMemory)) {
      if (k.length > 120) p(`Initial memory key "${k.slice(0, 30)}…" is too long (max 120)`);
      if (typeof v !== 'string') p(`Initial memory "${k}" must be text`);
    }
  }

  const seen = new Set();
  wf.nodes.forEach((n, i) => {
    if (!isObj(n)) return p(`nodes[${i}] must be an object`);
    const label = `${n.type ? n.type[0].toUpperCase() + n.type.slice(1) : 'Node'} "${n.name || n.id || i}"`;
    if (typeof n.id !== 'string' || !ID_RE.test(n.id)) p(`nodes[${i}] has an invalid id (1-80 letters, digits, _ or -)`);
    else if (seen.has(n.id)) p(`Node id "${n.id}" is used twice`, n.id);
    else seen.add(n.id);
    const id = typeof n.id === 'string' ? n.id : undefined;
    if (!NODE_TYPES.includes(n.type)) return p(`${label}: unknown type "${n.type}"`, id);
    str(n.name, `${label}: name`, id, { max: 120 });
    for (const k of ['x', 'y']) if (n[k] !== undefined && !Number.isFinite(n[k])) p(`${label}: ${k} must be a number`, id);
    const c = n.config;
    if (c === undefined) return;
    if (!isObj(c)) return p(`${label}: config must be an object`, id);

    if (n.type === 'agent') {
      str(c.model, `${label}: model`, id, { max: 200 });
      str(c.systemPrompt, `${label}: system prompt`, id, { max: 100_000 });
      str(c.prompt, `${label}: task prompt`, id, { max: 100_000 });
      if (c.temperature !== undefined && c.temperature !== null && c.temperature !== '' && !(typeof c.temperature === 'number' && c.temperature >= 0 && c.temperature <= 1)) {
        p(`${label}: temperature must be a number from 0 to 1 (or empty for the model default)`, id);
      }
      intIn(c.maxTokens, 1, 128_000, `${label}: max tokens`, id);
      if (c.tools !== undefined) {
        if (!Array.isArray(c.tools)) p(`${label}: tools must be a list`, id);
        else {
          const names = new Set();
          c.tools.forEach((t, j) => {
            if (!isObj(t) || typeof t.name !== 'string' || !t.name) return p(`${label}: tools[${j}] needs a name`, id);
            if (names.has(t.name)) p(`${label}: tool "${t.name}" is granted twice`, id);
            names.add(t.name);
            if (t.approval !== undefined && typeof t.approval !== 'boolean') p(`${label}: tool "${t.name}" approval must be true or false`, id);
          });
        }
      }
      const pm = c.permissions;
      if (pm !== undefined && !isObj(pm)) p(`${label}: permissions must be an object`, id);
      else if (pm) {
        for (const k of ['allowedHosts', 'memoryRead', 'memoryWrite', 'knowledge']) str(pm[k], `${label}: ${k}`, id, { max: 2000 });
        intIn(pm.maxToolCalls, 0, 50, `${label}: max tool calls`, id);
      }
      const kb = c.knowledge;
      if (kb !== undefined && !isObj(kb)) p(`${label}: knowledge settings must be an object`, id);
      else if (kb) {
        str(kb.collections, `${label}: knowledge collections`, id, { max: 2000 });
        if (kb.autoRetrieve !== undefined && typeof kb.autoRetrieve !== 'boolean') p(`${label}: knowledge autoRetrieve must be true or false`, id);
        intIn(kb.k, 1, 20, `${label}: knowledge passages`, id);
      }
      const m = c.memory;
      if (m !== undefined && !isObj(m)) p(`${label}: memory settings must be an object`, id);
      else if (m) {
        str(m.reads, `${label}: memory keys to inject`, id, { max: 2000 });
        str(m.writeKey, `${label}: memory key to save to`, id, { max: 120 });
        oneOf(m.writeMode, ['replace', 'append'], `${label}: memory write mode`, id);
      }
    } else if (n.type === 'condition') {
      oneOf(c.mode, ['expression', 'llm'], `${label}: mode`, id);
      str(c.expression, `${label}: expression`, id, { max: 2000 });
      str(c.question, `${label}: question`, id, { max: 4000 });
      str(c.model, `${label}: model`, id, { max: 200 });
    } else if (n.type === 'input') {
      str(c.defaultInput, `${label}: default input`, id, { max: 100_000 });
    } else if (n.type === 'output') {
      str(c.template, `${label}: template`, id, { max: 100_000 });
    }
  });

  const edgeIds = new Set();
  wf.edges.forEach((e, i) => {
    if (!isObj(e)) return p(`edges[${i}] must be an object`);
    if (typeof e.id !== 'string' || !ID_RE.test(e.id)) p(`edges[${i}] has an invalid id`);
    else if (edgeIds.has(e.id)) p(`Edge id "${e.id}" is used twice`);
    else edgeIds.add(e.id);
    if (typeof e.from !== 'string' || typeof e.to !== 'string') p(`edges[${i}] needs "from" and "to" node ids`);
    oneOf(e.fromPort, ['out', 'true', 'false'], `edges[${i}].fromPort`, typeof e.from === 'string' ? e.from : undefined);
    if (e.loop !== undefined && typeof e.loop !== 'boolean') p(`edges[${i}].loop must be true or false`);
    if (e.maxIterations !== undefined && !(isInt(e.maxIterations) && e.maxIterations >= 1)) p(`edges[${i}].maxIterations must be a whole number ≥ 1`);
  });
  return out;
}
