# Pravah — Agentic Workflow Operating System

A visual environment to **create, configure and execute multi-agent workflows**. Drag agents onto a canvas, wire them together, give each its own model, tools, permissions and memory access, branch on conditions, then watch the run unfold in a live trace.

Zero dependencies — Node ≥ 20 and a browser.

```bash
npm start            # http://127.0.0.1:4710
npm test             # engine, loops, MCP, tools, security, provider, server and docs tests (also run in CI)
```

To use real Claude models, start the server with a key (it never reaches the browser):

```bash
ANTHROPIC_API_KEY=sk-ant-… npm start
```

Without a key everything still runs on the built-in **Simulator** model, so you can explore the whole system offline. Four example workflows are added on first start (and new examples reach existing installs once; ones you delete stay deleted); in **Workflow → Set model for all agents** you can switch them to Claude in one click.

**New here?** Open **How it works** in the top bar (or `/how-it-works.html`) for the architecture, data-flow and system-design diagrams, how an agent starts and ends, how memory works, and every architectural decision with how to verify it. It is rendered from [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## What you can do

| Capability | Where |
|---|---|
| Drag-and-drop agent nodes, connect ports, pan / zoom, undo / redo, autosave | Canvas + palette |
| Assign a different model per agent (`claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, Simulator, or any `claude-*` id) | Inspector → Model |
| Grant tools, require **human approval** per tool, restrict hosts / memory keys, cap tool calls | Inspector → Tools & permissions |
| Use tools from any **MCP server** (stdio or HTTP) with the same grants and approvals | `mcp.json` + Workflow → MCP servers |
| Conditional execution: **expression** branches or a **model yes/no gate**; untaken branches are skipped | Condition / Model gate nodes |
| **Loops**: send a Condition's port back to an earlier node, with an iteration cap | Drag from a condition port to an upstream node |
| Shared memory between agents: inject keys into context, save output to a key, `memory_get` / `memory_set` tools, seed values, optionally **persist across runs** | Inspector → Shared memory, Memory tab |
| Monitor execution: live node states, flowing edges, waterfall timeline, every LLM call / tool call / memory access / permission decision, token usage | Trace tab |
| Review past runs and replay their traces | Runs tab |

## Concepts

**Nodes** — `Input` (start), `Agent` (LLM + tools + memory), `Condition` (two output ports: ✓ true / ✗ false), `Output` (collects the result). Apart from loop edges (below) the graph must be acyclic.

**Execution** — a node runs when all its incoming edges are resolved and at least one is *active*. A node with no active input is *skipped* and the skip propagates, so untaken branches never run. Independent branches run in parallel (`Max parallel nodes`). On failure the run either stops or skips that branch (`When a node fails`); a run where nothing reached an Output node is reported as failed.

**Loops** — drag a Condition's port (usually ✗ false) back onto a node *upstream* of it and a dashed amber **loop edge** is created. Each time that port is taken, the nodes from the loop target down to the condition (plus everything after the condition) run again, up to **Max iterations** (default 3, max 20, editable on the edge). The loop target also receives the condition's text over the loop edge (e.g. the critic's feedback), and shared memory keeps its values between passes, so a Writer can read `{{memory.feedback}}` and its own previous `{{memory.draft}}`. When the cap is reached the run does **not** fail: the condition exits through its other port. Nodes outside the loop body run once, and a run-wide limit (`settings.maxNodeRuns`, default 500) stops runaway nested loops. The trace shows each pass (`Writer ↻2`, `loop.iteration`, `loop.exhausted`). Only a Condition can own a loop edge; every other cycle is still rejected.

**Prompt templates** — `{{input}}`, `{{inputs}}` (labelled upstream outputs), `{{prev}}`, `{{memory.key}}`, `{{nodes.<node_name_slug>.output}}`. Click a variable chip in the inspector to insert it.

**Condition expressions** — a small safe language (no `eval`):
`num(match(output, "SCORE: *([0-9]+)")) >= 7 && !contains(output, "reject")`
Variables: `output`, `json`, `input`, `memory.key`, `nodes.slug.output`. Functions: `contains match num len lower upper trim startsWith endsWith json round floor ceil abs min max has`. The inspector validates syntax live and has a *Try it* box.

**Permissions are deny-by-default.** An agent only sees tools you tick. Beyond that:

- `http_fetch` needs **Allowed hosts** (`api.github.com, *.wikipedia.org`); private / loopback / link-local addresses are always blocked, redirects are re-checked.
- File tools are confined to `./workspace` (symlink-escape checked). `write_file` defaults to **ask**.
- Memory tools only touch keys matching the agent's read / write glob lists.
- Each tool can be set to **ask**: the run pauses, an approval card appears, and nothing executes until you approve.
- A per-agent tool-call budget stops runaway loops.

Every denial is a trace event and is returned to the model as a tool error so it can adapt.

## Architecture

Full write-up with diagrams, the decision log (AD-01…AD-44), limits, failure modes and a review checklist: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

```
shared/   expr.js  graph.js  schema.js  scope.js  ← used by BOTH server and browser (validation, expressions, templates)
server/   engine.js   DAG scheduler, agent/tool loop, approvals, tracing
          providers.js  Anthropic + offline Simulator behind one interface
          tools.js    sandboxed tool registry      memory.js  shared blackboard
          store.js    JSON files in ./data         server.js  REST + SSE, static files
public/   vanilla ES modules: canvas · inspector · panels · topbar · palette
```

Traces are plain events (`run.start`, `node.start`, `llm.request/response`, `tool.call/result`, `memory.read/write`, `condition.eval`, `permission.denied`, `approval.requested/resolved`, `node.end`, `run.end`) streamed over SSE and stored with each run in `data/runs/`. Workflows are portable JSON (Workflow menu → Export / Import).

REST: `GET/POST /api/workflows`, `GET/PUT/DELETE /api/workflows/:id`, `POST /api/runs`, `GET /api/runs/:id`, `GET /api/runs/:id/events` (SSE), `POST /api/runs/:id/cancel`, `POST /api/runs/:id/approvals/:approvalId`.

## Security notes

This is a local developer tool that can run tools on your machine.

- Binds to `127.0.0.1` only; mutating requests with a foreign `Origin` are rejected so a web page you visit can't drive it.
- The API key is read from the server environment only.
- `http_fetch` only reaches hosts on the agent's allow-list; private and loopback addresses are blocked, and the connection goes to the exact address that was checked (no DNS-rebinding window). Redirects are checked hop by hop.
- Workflow JSON is shape-checked on save, import and run; a bad file is refused with a list of what is wrong.
- Anyone who can reach the port can run workflows — don't expose it to a network.

## MCP tools

Agents can use tools from any [MCP](https://modelcontextprotocol.io) server. List servers in `mcp.json` (git-ignored; start from `mcp.example.json`):

```json
{
  "mcpServers": {
    "demo":   { "command": "node", "args": ["examples/mcp/demo-server.mjs"] },
    "github": { "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" } }
  }
}
```

Then **Workflow → MCP servers → Reload**. Each server's tools appear in the agent inspector as `mcp__<server>__<tool>` and are granted per agent like built-in tools: same approvals, budgets, trace and result clipping. Tools the server does not mark read-only start as **ask**. Don't trust a server's read-only claims? Add `"approval": "always"` to it: every call of every tool of that server then waits for you, and no workflow can turn that off.

- Servers are defined **only** in that file, never in a workflow, so importing a workflow cannot start programs.
- stdio servers get a minimal environment; pass what they need under `env` (`${VAR}` reads from Pravah's environment).
- Supported: tools over stdio and Streamable HTTP. Not yet: resources, prompts, sampling, OAuth sign-in.
- `examples/mcp/demo-server.mjs` is a ~100-line MCP server with no dependencies you can copy. The **MCP tools demo** example workflow uses it (runs offline on the Simulator).

## Reliability and cost guards

- **Crash-safe traces** — every event of a live run is appended to `data/runs/<id>.events.ndjson`. If the server dies mid-run, the next start lists that run as **Interrupted** with its trace up to the crash. Interrupted runs are never resumed automatically (that could repeat tool calls); re-run them yourself.
- **Cut-off answers** — when a model hits an agent's *Max tokens*, the trace shows `llm.truncated`, the node shows ⚠ cut off and the run gets a warning. Workflow → *When an answer is cut off* → *Fail the node* makes it an error instead. A tool call that was cut off is never executed.
- **Token budget** — Workflow → *Token budget per run* stops the whole run (status failed) once input + output tokens pass the limit. Off by default.
- **Concurrent runs** — at most 4 at once (`PRAVAH_MAX_RUNS`); more get HTTP 429.
- **Large tool results** — the model sees at most 16 000 characters of one tool result, with a note saying how much was left out.

## Known limits / next steps

- Loops only go through a Condition's loop edge (one loop edge per port); arbitrary cycles are not supported.
- The Anthropic provider is covered by tests against a local fake of the Messages API, but has **not** been exercised against the live API in this repo.
- One user, no auth, JSON-file storage. The token budget counts tokens, not money.
