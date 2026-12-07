# Pravah — Architecture, Data Flow & System Design

> The single reference for **how Pravah works**: what runs where, how an AI agent starts and ends, how memory behaves, every architectural decision (with the alternatives we rejected and how to check each one), and the system-design view (limits, failure modes, scale-out path).
>
> Every claim here was written against the code in this repository. Where something is a **known gap**, it says so. Section 13 is a checklist you can use to confirm the decisions yourself.

**Contents**

1. [The 60-second version](#1-the-60-second-version)
2. [System context](#2-system-context)
3. [Architecture: components](#3-architecture-components)
4. [Data model](#4-data-model)
5. [How a run works, end to end](#5-how-a-run-works-end-to-end)
6. [How an AI agent starts and ends](#6-how-an-ai-agent-starts-and-ends)
7. [Memory](#7-memory)
8. [Data flow diagrams](#8-data-flow-diagrams)
9. [Tools, permissions and security](#9-tools-permissions-and-security)
10. [Observability: the trace](#10-observability-the-trace)
11. [Architectural decision log](#11-architectural-decision-log)
12. [System design](#12-system-design)
13. [Review checklist: make sure of these](#13-review-checklist-make-sure-of-these)
14. [Glossary and file map](#14-glossary-and-file-map)
15. [SaaS layer: accounts, credits, knowledge and audit](#15-saas-layer-accounts-credits-knowledge-and-audit)

---

## 1. The 60-second version

Pravah lets you draw a graph of **agents**, wire them together, and run it.

1. You build a **workflow**: a JSON document of *nodes* (Input, Agent, Condition, Output) and *edges*. The browser edits it and the server saves it as a JSON file.
2. When you press **Run**, the browser sends the workflow and an input string to the server. The server creates a **Run** object and returns its id immediately.
3. The Run's **scheduler** walks the graph. A node starts when all its incoming edges are resolved and at least one is *active*. Independent nodes run in parallel.
4. An **agent node** is *not a process*. It is one function call that turns the node's configuration into a **model conversation**: assemble a prompt, call the model, execute any tools it asks for (checking permissions, budgets and human approvals), and repeat until the model answers in plain text. That text is the node's output and travels along the outgoing edges to the next nodes.
5. Agents cooperate in two ways: by passing **text along edges**, and through a **shared memory** (a key/value blackboard) they read and write.
6. Every step emits an **event**. Events stream to the browser over SSE, where a reducer turns them into the live canvas, trace, memory and output views. At the end, the full event list is saved with the run.
7. A **Condition** node picks a branch. One of its ports may be a **loop edge** back to an earlier node, which re-runs part of the graph up to a limit.

```mermaid
flowchart LR
  A["Design the graph<br/>in the browser"] --> B["Save as JSON"]
  B --> C["Run: POST workflow + input"]
  C --> D["Scheduler walks the graph"]
  D --> E["Agent node =<br/>one model conversation<br/>with tools and memory"]
  E --> F["Output text flows<br/>along edges"]
  F --> D
  D --> G["Events stream to UI<br/>and are saved"]
```

---

## 2. System context

**Goals:** let a person build, configure and execute multi-agent workflows visually, with per-agent model choice, tool permissions, conditional execution, shared memory and a full execution trace.

**Non-goals (today):** multi-user hosting, authentication, durable job queues, running untrusted workflows from strangers, arbitrary cyclic graphs, streaming tokens to the UI.

```mermaid
flowchart LR
  user(["Builder / operator"])
  subgraph local["Your machine — everything binds to 127.0.0.1"]
    ui["Browser UI<br/>editor, inspector, trace"]
    srv["Pravah server<br/>Node, zero dependencies"]
    fs[("data/ and workspace/<br/>JSON files and file sandbox")]
  end
  claude["Anthropic Messages API"]
  web["Allow-listed web hosts<br/>via the http_fetch tool"]
  mcpx["MCP servers<br/>local processes or HTTP endpoints<br/>listed in mcp.json"]
  user --> ui
  ui <-->|"REST + Server-Sent Events"| srv
  srv <-->|"read / write"| fs
  srv -->|"HTTPS, API key from server env"| claude
  srv -->|"HTTP GET, only allowed hosts"| web
  srv <-->|"JSON-RPC over stdio or HTTP"| mcpx
```

| External party | What crosses the boundary | Trust |
|---|---|---|
| Browser UI | Workflow JSON, run input, approvals; receives events | Same-origin only (Origin check) |
| Anthropic API | Prompts, tool definitions → text/tool calls, token usage | Model output is **untrusted input** to the tool layer |
| Web hosts | GET requests from `http_fetch` | Content is **untrusted data** that may reach the model |
| File system | `data/` (app state), `workspace/` (agent sandbox) | Agents can only touch `workspace/` |
| MCP servers | Tool lists and tool calls (arguments → results) | Configured by **you** in `mcp.json`; their tool descriptions, annotations and results are **untrusted data** |

---

## 3. Architecture: components

```mermaid
flowchart TB
  subgraph Browser["Browser — vanilla ES modules, no build step"]
    main["main.js<br/>boot, shortcuts"]
    bstore["store.js<br/>state, undo, autosave"]
    canvas["canvas.js<br/>graph editor"]
    insp["inspector.js<br/>node config forms"]
    panels["panels.js<br/>trace, memory, output, runs"]
    runjs["run.js<br/>SSE client + event reducer"]
    chrome["topbar.js, palette.js"]
  end
  subgraph Shared["shared/ — the same files run on both sides"]
    graphjs["graph.js<br/>validation, loops, cycles"]
    expr["expr.js<br/>safe expression language"]
    scope["scope.js<br/>template + scope building"]
  end
  subgraph Server["Node server — standard library only"]
    http["server.js<br/>REST, SSE, static files, origin check"]
    engine["engine.js<br/>Run: scheduler, agent loop, approvals"]
    prov["providers.js<br/>Anthropic + Simulator"]
    tools["tools.js<br/>sandboxed tool registry"]
    mem["memory.js<br/>shared blackboard"]
    sstore["store.js<br/>atomic JSON persistence"]
    rlog["runlog.js<br/>write-ahead log, crash recovery"]
    mcpc["mcp.js<br/>MCP client: stdio + HTTP"]
  end
  disk[("data/workflows<br/>data/runs<br/>data/memory")]
  ws[("workspace/")]
  api["Anthropic API"]

  main --> bstore
  canvas --> bstore
  insp --> bstore
  panels --> runjs
  runjs --> bstore
  bstore --> graphjs
  insp --> expr
  insp --> scope
  http --> engine
  http --> sstore
  engine --> graphjs
  engine --> expr
  engine --> scope
  engine --> prov
  engine --> tools
  engine --> mem
  tools --> mem
  tools --> ws
  http --> mcpc
  mcpc -->|"registers mcp__server__tool"| tools
  mcpc --> mcpsrv["MCP servers"]
  sstore --> disk
  http --> rlog
  rlog --> disk
  prov --> api
  runjs <-->|"SSE"| http
  bstore <-->|"REST"| http
```

| Module | Single responsibility | Does **not** do |
|---|---|---|
| `shared/graph.js` | What a valid workflow is: acyclic forward graph, loop rules, validation | Execute anything |
| `shared/schema.js` | The shape of workflow JSON: types and ranges of settings, node config and edges (`checkShape`, run first by `validateWorkflow`) | Graph rules |
| `shared/expr.js` | Parse and evaluate condition expressions and calculator math safely | Touch the network, files or JS globals |
| `shared/scope.js` | Build the variables prompts/expressions can see; render `{{templates}}` | Call models |
| `server/engine.js` | Run lifecycle, scheduling, agent tool loop, approvals, loops, events | Persist or serve HTTP |
| `server/providers.js` | Turn one request into one model response (Anthropic or Simulator) | Know about workflows |
| `server/tools.js` | Implement tools and enforce each tool's own checks | Decide *which* agent may use it (the engine does) |
| `server/mcp.js` | Read `mcp.json`, connect to MCP servers, keep their tools in the same registry as the built-ins | Decide permissions (the engine applies the same grants, approvals and budgets) |
| `server/memory.js` | Hold key/value entries with version and author | Enforce who may read (the tools/engine do) |
| `server/store.js` | Read/write JSON files atomically, validate ids | Business logic |
| `server/runlog.js` | Append each event of a live run to disk; turn leftover logs into `interrupted` runs at startup | Decide run outcomes |
| `server/server.js` | HTTP surface, SSE streaming, run registry, security headers/checks | Scheduling |
| `public/js/*` | Edit the graph, show state; derive all run state from events | Decide execution semantics |

**Rule that keeps this honest:** validation, expressions and templates live in `shared/` and are imported by both sides, so the editor's "Valid" badge and the server's run-start check cannot disagree.

---

## 4. Data model

```mermaid
erDiagram
  WORKFLOW ||--o{ NODE : contains
  WORKFLOW ||--o{ EDGE : contains
  NODE ||--o{ EDGE : "is source or target of"
  WORKFLOW ||--o{ RUN : "executed as"
  RUN ||--|{ EVENT : "append-only trace"
  RUN ||--o{ MEMORY_ENTRY : "blackboard at end"
  WORKFLOW ||--o| PERSISTED_MEMORY : "only if scope is persistent"
  WORKFLOW {
    string id
    string name
    json settings
    json seedMemory
  }
  NODE {
    string id
    string type "input, agent, condition, output"
    string name
    number x
    number y
    json config
  }
  EDGE {
    string id
    string from
    string fromPort "out, true, false"
    string to
    boolean loop "optional"
    number maxIterations "loop edges only"
  }
  RUN {
    string id
    string status
    string input
    json nodeStates
    json usage
  }
  EVENT {
    number seq
    string type
    number t "ms since run start"
    string nodeId
    json data
  }
  MEMORY_ENTRY {
    string key
    string value
    number version
    string writtenBy
    string at
  }
```

**A workflow** (`data/workflows/<id>.json`) — abbreviated:

```json
{
  "id": "wf_research_review",
  "name": "Research → Write → Review loop",
  "settings": { "memoryScope": "run", "onError": "stop", "maxParallel": 4 },
  "seedMemory": { "audience": "Engineering leaders" },
  "nodes": [
    { "id": "writer", "type": "agent", "name": "Writer", "x": 620, "y": 360,
      "config": {
        "model": "claude-sonnet-5-5",
        "systemPrompt": "You are a writing agent…",
        "prompt": "Plan: {{memory.plan}}",
        "tools": [{ "name": "memory_get", "approval": false }],
        "permissions": { "allowedHosts": "", "maxToolCalls": 6, "memoryRead": "plan", "memoryWrite": "" },
        "memory": { "reads": "audience,notes", "writeKey": "draft", "writeMode": "replace" } } },
    { "id": "gate", "type": "condition", "name": "Good enough?",
      "config": { "mode": "expression", "expression": "num(match(output, \"SCORE: *([0-9]+)\")) >= 7" } }
  ],
  "edges": [
    { "id": "e6", "from": "critic", "fromPort": "out", "to": "gate" },
    { "id": "e7", "from": "gate", "fromPort": "true", "to": "out_ok" },
    { "id": "e8", "from": "gate", "fromPort": "false", "to": "writer", "loop": true, "maxIterations": 3 }
  ]
}
```

**What travels on an edge is text.** A node's output is a string. Structured data is parsed on demand (`json` in expressions) rather than carried as typed objects (see AD-09).

**A trace event** (the unit of observability):

```json
{ "seq": 17, "type": "tool.call", "t": 1243, "ts": "2026-12-06T16:52:10.114Z",
  "nodeId": "analyst", "nodeName": "Analyst", "nodeType": "agent",
  "data": { "tool": "calculator", "input": { "expression": "(1250 * 1.18) + 340" }, "callId": "tu_…", "risk": "safe" } }
```

**A memory entry:** `{ "value": "…", "version": 3, "writtenBy": "Writer", "at": "2026-12-06T16:52:11Z" }`.

---

## 5. How a run works, end to end

### 5.1 Run lifecycle

```mermaid
stateDiagram-v2
  [*] --> pending: new Run
  pending --> running: start
  running --> failed: invalid workflow
  running --> failed: node error and onError is stop
  running --> failed: nothing reached an Output node after node errors
  running --> failed: token budget exceeded
  running --> cancelled: cancel
  running --> completed: every node settled
  running --> interrupted: server stopped mid-run, set on next start
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
  interrupted --> [*]
```

**Starting a run** (`POST /api/runs`):

1. `server.js` normalises the workflow (size limits: ≤ 200 nodes, ≤ 600 edges) and refuses with **HTTP 429** if `PRAVAH_MAX_RUNS` runs (default 4) are already in progress.
2. Initial memory is built: the workflow's `seedMemory`, then persisted memory on top if `memoryScope` is `persistent` (**persisted wins**).
3. A `Run` is created and registered in an in-memory map, and a **write-ahead log** (`data/runs/<id>.events.ndjson`) is attached: a header line with the workflow, then one line per event as it happens. `run.start()` is launched **without awaiting**; the response `{ runId }` returns immediately.
4. `start()` emits `run.start`, re-validates the workflow with the shared validator (errors ⇒ run fails with the messages), emits `memory.init` if there is initial memory, and starts the scheduler.
5. The browser opens `GET /api/runs/:id/events` (SSE). The server first **replays** every event so far, then streams new ones.

**Ending a run** (`finish()`), resolved in this order:

| Condition | Final status |
|---|---|
| `cancel()` was called | `cancelled` |
| The run's token budget (`maxRunTokens`) was exceeded | `failed` (error = `Token budget exceeded: X of Y tokens used`) — regardless of `onError` |
| A node failed and `onError` is `stop` | `failed` (error = `Node: message`) |
| Nodes failed under `onError: continue` **and no Output node was reached** | `failed` (error names the first failed node) |
| Otherwise | `completed` |

If the process dies before that (crash, `kill -9`, power loss), the log stays behind. On the next start the server turns every leftover log into a run record with status **`interrupted`**: the partial trace is kept, nodes that were running are marked `interrupted`, and a synthetic `run.end` (`recovered: true`) closes the trace. If the log already contained `run.end` (the run finished but its record could not be written), the real outcome is kept instead.

Then: the final output is the joined text of every Output node reached (or, if none exists and the run completed, the last finished non-condition node); `run.end` is emitted; the SSE stream sends `event: end` and closes; the full record is written to `data/runs/<id>.json` and only then is the write-ahead log deleted; and if the scope is `persistent` and the run did not fail, memory is written to `data/memory/<workflowId>.json`.

### 5.2 The scheduler

Each edge is `unresolved`, `active` or `inactive`. A node is **ready** when no incoming edge is unresolved.

```mermaid
flowchart TD
  tick["tick()"] --> pick{"Next pending node"}
  pick -->|"none left and nothing in flight"| fin["finish the run"]
  pick --> unres{"Any incoming edge<br/>unresolved?"}
  unres -->|yes| pick
  unres -->|no| dead{"Has incoming edges<br/>and none active?"}
  dead -->|yes| skip["Mark skipped<br/>mark its outgoing edges inactive"] --> pick
  dead -->|no| cap{"Running nodes<br/>below maxParallel?"}
  cap -->|no| pick
  cap -->|yes| go["Run node asynchronously"]
  go --> after["afterNode"]
  after --> loopq{"Condition took<br/>a loop port?"}
  loopq -->|no| resolve["Resolve outgoing edges"] --> tick
  loopq -->|"yes, under the limit"| back["loopBack: reset body and re-arm"] --> tick
  loopq -->|"yes, at the limit"| force["Force the other port<br/>emit loop.exhausted"] --> resolve
```

How a finished node resolves its outgoing edges:

| Source node ended as | Outgoing edge becomes |
|---|---|
| `done`, not a Condition | all `active` |
| `done` Condition took port P | edges from P `active`, edges from the other port `inactive` |
| `skipped` | all `inactive` (so **skips propagate downstream**: untaken branches never run) |
| `error` with `onError: continue` | all `inactive` |
| `error` with `onError: stop` | run aborts; in-flight nodes are cancelled via `AbortSignal` |

A node with several inputs runs when **at least one** is active (an Output after a branch/merge works naturally). Its `{{inputs}}` contains only the active upstream outputs, labelled by node name when there is more than one.

### 5.3 Loops

A **loop edge** goes from a Condition's port back to an *upstream* node. When that port is taken and the count is under the limit (default 3, max 20), `loopBack` does:

1. Compute the **reset set**: the *loop body* (every node on a forward path from the loop target to the condition) plus everything downstream of the condition.
2. Remember the condition's text as **loop carry** (it becomes an extra input to the loop target on the next pass — e.g. the critic's feedback).
3. Emit `loop.iteration`, set those nodes back to `pending`, mark their outgoing edges `unresolved`, and mark the loop edge `active`.
4. The scheduler naturally re-runs the target and everything after it.

Nodes **outside** the body (e.g. a researcher running in parallel before the writer) are not reset and run once. At the limit the condition is **forced** through its other port and the run continues normally — a loop never fails a run by itself. A run-wide guard (`maxNodeRuns`, default 500) catches runaway nested loops.

---

## 6. How an AI agent starts and ends

### 6.1 What an "agent" is

An agent node is **not** a long-lived process, thread or object with its own state. It is the function `runAgent(node, scope)`. Everything an agent "knows" when it starts comes from five places, and everything it "remembers" afterwards is what it deliberately writes out. This is the most important thing to internalise about the system.

### 6.2 When an agent starts

| Trigger | What happens |
|---|---|
| **Normal start** | The scheduler finds the node ready (all incoming edges resolved, ≥ 1 active), marks it `running`, and calls `executeNode` → `runAgent`. |
| **Loop re-start** | `loopBack` reset the node to `pending`; it is scheduled again with `iterations` incremented. It starts a **fresh conversation** — nothing is carried except via memory and the loop-carry input. |
| **Never started** | The node is `skipped` (no active input), or the run was cancelled/failed first. |

**What the agent receives (in this order):**

```mermaid
flowchart TD
  runInput["Run input string"] --> scope
  upstream["Outputs of ACTIVE upstream nodes<br/>plus loop carry on later passes"] --> scope
  memvals["All shared-memory values"] --> scope
  nodesv["Other nodes' outputs, by name slug"] --> scope
  scope["scope: input, inputs, prev, memory, nodes"]
  scope --> sysT["systemPrompt template rendered"]
  scope --> taskT["task prompt template rendered<br/>default is the text {{inputs}}"]
  readkeys["memory.reads keys that exist<br/>each capped at 6000 chars"] --> sysF
  sysT --> sysF["Final system prompt =<br/>rendered text + Shared memory section"]
  grants["Granted tools only"] --> llm
  sysF --> llm["Model call"]
  taskT --> llm
```

Start sequence: `node.start` (with `iteration`) → `memory.read` (if keys were injected) → first `llm.request`.

### 6.3 What happens while it runs

```mermaid
sequenceDiagram
  autonumber
  participant S as Scheduler
  participant E as Engine runAgent
  participant M as Shared memory
  participant P as Provider (Claude or Simulator)
  participant T as Tool registry
  participant H as Human in the UI
  S->>E: executeNode with the active edges
  E->>E: emit node.start, build scope
  E->>M: read keys that match memory.reads
  M-->>E: values (emit memory.read)
  E->>E: render system prompt and task prompt
  loop until the model answers without tools
    E->>P: complete with system, messages and granted tools
    P-->>E: text and or tool_use blocks (emit llm.request and llm.response)
    alt response contains tool_use
      E->>E: is the tool granted? is budget left?
      opt tool is marked ask
        E->>H: approval.requested
        H-->>E: approve or deny (10 min timeout means deny)
      end
      E->>T: run(input, ctx)
      T->>M: memory_get or memory_set, key globs enforced
      T-->>E: result or error
      E->>E: append tool_result to the conversation
    else plain text
      E->>E: stop, the text is the answer
    end
  end
  E->>M: write output to writeKey (replace or append)
  E-->>S: node.end with output, usage and branch
```

The conversation (`messages`) is a local array inside `runAgent`. It exists only for this one execution and is discarded afterwards.

### 6.4 Every way an agent ends

```mermaid
flowchart TD
  llm["Call the model"] --> r{"Response has<br/>tool_use blocks?"}
  llm -.->|"provider error"| perr["END: node.error"]
  llm -.->|"run cancelled"| cnl["END: cancelled"]
  r -->|no| ok["END normal<br/>output = last text block"]
  llm -.->|"stop_reason is max_tokens"| tr{"onTruncation?"}
  tr -->|warn| trw["END with warning:<br/>partial text kept, cut-off tool calls not run"]
  tr -->|fail| trf["END: node.error"]
  llm -.->|"run token budget exceeded"| bud["END: run stops, failed"]
  r -->|yes| g{"Tool granted<br/>to this node?"}
  g -->|no| d1["tool_result error:<br/>not granted, traced"] --> nxt
  g -->|yes| b{"Within maxToolCalls?"}
  b -->|no| d2["tool_result error:<br/>budget exhausted"] --> nxt
  b -->|yes| ap{"Marked ask?"}
  ap -->|yes| hum{"Human decision"}
  hum -->|"deny or timeout"| d3["tool_result error:<br/>rejected"] --> nxt
  hum -->|approve| run["Run the tool"]
  ap -->|no| run
  run --> nxt["Append tool_results"]
  nxt --> guard{"turn is at least<br/>maxToolCalls + 2?"}
  guard -->|yes| forced["END forced:<br/>stopped, tool loop limit reached"]
  guard -->|no| llm
```

| # | How it ends | Output of the node | Effect on the run |
|---|---|---|---|
| 1 | **Normal**: model replies with no tool calls | The model's text | Edges become active; flow continues |
| 2 | **Tool-loop guard**: still asking for tools after `maxToolCalls + 2` turns | Last text seen, or `(stopped: tool loop limit reached)` | Node is `done`; flow continues |
| 3 | **Denied / over-budget tool call** | The model gets an error `tool_result` and may adapt; this alone does not end the agent | None by itself; traced as `permission.denied` |
| 4 | **Provider error** (after 3 retries on 429/529/5xx) | none | `node.error` → `onError: stop` fails the run; `continue` skips that branch |
| 5 | **Cancel** (Stop button) | none | `AbortSignal` aborts the model call/fetch; node `cancelled`; run `cancelled` |
| 6 | **Approval timeout** (10 min) | — | Treated as a denial (case 3) |
| 7 | **Loop reset** | The previous output is discarded when the node is reset | Node starts a new pass |
| 8 | **Cut off at Max tokens** (`stop_reason: max_tokens`) | `warn` (default): the partial text, flagged `truncated`; a cut-off tool call is **never executed**. `fail`: none | `llm.truncated` event; `warn` adds a run warning and flow continues; `fail` is a `node.error` |
| 9 | **Token budget exceeded** (any node's model call pushes the run over `maxRunTokens`) | none | `budget.exceeded`; every in-flight node is aborted; run `failed` whatever `onError` says |

After any normal end the engine, in order: records `usage`, writes the output to the node's **`writeKey`** (if set) as `memory.write`, emits `node.end`, and resolves outgoing edges.

> **Why a cut-off tool call is never run:** when the model hits its token limit in the middle of a tool call, the call's input may be incomplete (half a file, half a URL). Executing it could do the wrong thing, so the engine drops it and says so in the trace (`droppedToolCalls`).

### 6.5 Node state machine

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running: inputs resolved and one is active
  pending --> skipped: inputs resolved and none active
  pending --> skipped: run stopped or unreachable
  running --> waiting: approval requested
  waiting --> running: approval resolved
  running --> done: node.end
  running --> error: node.error
  running --> cancelled: aborted
  done --> pending: loop.iteration resets it
  skipped --> pending: loop.iteration resets it
```

### 6.6 Other node types, briefly

| Node | Starts when | Ends with | Uses a model? |
|---|---|---|---|
| **Input** | No incoming edges: at run start | Output = run input, or its default input if empty | No |
| **Condition (expression)** | Ready like any node | Branch `true`/`false`; passes the upstream text through unchanged | No (safe evaluator) |
| **Condition (model gate)** | Ready | Branch from one model call answering YES/NO | Yes, one call, no tools |
| **Output** | Ready (≥ 1 active input) | Renders its template; recorded as a result | No |

### 6.7 Worked example: the trace of one agent

`Analyst` with `calculator` (free) and `write_file` (ask), input *"Compute (1250 * 1.18) + 340 and save the report to report.md"*:

| t | Event | Meaning |
|---|---|---|
| 0 ms | `node.start` | Scheduler started the agent (pass 1) |
| 0 ms | `llm.request` | First model call: 1 message, 3 tools offered |
| 266 ms | `llm.response` | Model wants `calculator` |
| 267 ms | `tool.call` → `tool.result` | `calculator` returns `1815`, no approval needed |
| 270 ms | `llm.request` → `llm.response` | Second call (3 messages); model wants `write_file` |
| 570 ms | `approval.requested` | **Run pauses**; node shows "waiting for approval" |
| — | `approval.resolved` | You clicked Approve |
| — | `tool.call` → `tool.result` | File written to `workspace/report.md` |
| — | `llm.request` → `llm.response` | Final call: plain text, no tool calls |
| — | `node.end` | Agent **ends normally**; Output node starts |

---

## 7. Memory

"Memory" means five different things in this system. Mixing them up is the most common source of confusion, so they are separated here.

| Kind | Scope and lifetime | Who sees it | Stored where |
|---|---|---|---|
| **1. Conversation** | One agent, one pass. Discarded at node end. | Only that agent | Local `messages` array |
| **2. Shared memory (blackboard)** | One run. | All agents, subject to key permissions | `Run.memory` (RAM) |
| **3. Persisted memory** | Across runs of one workflow. Opt-in per workflow. | Same as 2, loaded at run start | `data/memory/<workflowId>.json` |
| **4. Seed memory** | Initial values of 2, defined in the workflow | Same as 2 | `seedMemory` in the workflow JSON |
| **5. Loop carry** | One loop edge, across passes. | The loop target as an extra input | `Run.loopCarry` (RAM) |

```mermaid
flowchart LR
  subgraph agentpass["Per agent, per pass — private and ephemeral"]
    conv["Conversation<br/>messages array"]
  end
  subgraph runscope["Per run — shared blackboard"]
    bb[("Memory<br/>key → value, version,<br/>writtenBy, at")]
  end
  subgraph acrossruns["Across runs — opt-in"]
    pm[("data/memory/WORKFLOW_ID.json")]
  end
  seed["seedMemory in the workflow"] -->|"run start, fills keys that are absent"| bb
  pm -->|"run start, persisted values win"| bb
  bb -->|"run end, unless the run failed"| pm
  wkey["Agent writeKey<br/>after every pass"] -->|"replace or append"| bb
  wtool["memory_set tool<br/>key must match memoryWrite"] --> bb
  bb -->|"memory.reads keys,<br/>injected into system prompt, 6000 chars each"| conv
  bb -->|"{{memory.key}} in prompts, full value"| conv
  bb -->|"memory_get / memory_list tools,<br/>key must match memoryRead"| conv
  bb -->|"memory.key in condition expressions"| cond["Condition nodes"]
```

### 7.1 Write paths

| Path | When | Permission check | Event |
|---|---|---|---|
| `memory.writeKey` on the node | Automatically after the agent ends normally | None needed — it is the node's own configuration | `memory.write` (`via: output`) |
| `memory_set` tool | Whenever the model decides, mid-conversation | `memoryWrite` glob list, **empty = none** | `memory.write` (`via: tool`) or `permission.denied` |
| `memoryMode` | `replace` (default) overwrites; `append` joins with a blank line | — | `mode` in the event |

### 7.2 Read paths

| Path | Behaviour | Limit |
|---|---|---|
| **Context injection** (`memory.reads`) | Matching existing keys are appended to the system prompt under "# Shared memory" | 6000 chars per key |
| **Templates** `{{memory.key}}` | Resolved when the node starts | none |
| **`memory_get` / `memory_list` tools** | Model reads on demand | `memoryRead` globs; **empty = none** |
| **Expressions** `memory.key` | Available to conditions | none |

### 7.3 Consistency semantics (what to rely on)

- Each entry has a **`version`** (increments on every write) and **`writtenBy`** (node name) — visible in the Memory tab and in `memory.write` events.
- **Last write wins.** JavaScript is single-threaded so writes never tear, but when two parallel agents write the same key the *order is whatever finishes last*. Use `append` mode, or different keys, if both results matter.
- There are **no transactions or locks** across keys.
- A value is a **string** (≤ 200 000 chars; key ≤ 120 chars).
- Memory is **per workflow**; two workflows never share it.
- **Loops:** memory persists between passes. That is what lets a Writer read its previous `draft` and the Critic's `feedback`. The *conversation* does not persist; only memory and the loop-carry text do.
- **Persisted memory** is saved at run end whenever status is not `failed` (so a **cancelled** run still saves what had been written). "Clear persisted" deletes the file.

### 7.4 Memory lifecycle

```mermaid
sequenceDiagram
  participant W as Workflow JSON
  participant D as data/memory file
  participant R as Run.memory
  participant A as Agents
  W->>R: seedMemory (keys not already present)
  D->>R: persisted entries (override seeds), only if scope is persistent
  R->>R: emit memory.init
  loop during the run
    A->>R: writeKey after each pass, or memory_set
    R->>R: version + 1, writtenBy = node, emit memory.write
    R-->>A: reads via injection, templates, tools
  end
  R->>D: save all entries, only if scope is persistent and status is not failed
```

---

## 8. Data flow diagrams

### 8.1 Authoring: editing and saving

```mermaid
flowchart LR
  U["User action<br/>drag, connect, type"] --> M["store.js mutation"]
  M --> V["validateWorkflow<br/>shared/graph.js"]
  V --> R["canvas, inspector,<br/>validity badge re-render"]
  M --> H["Undo snapshot<br/>coalesced by key, 1 s"]
  M -->|"debounced 500 ms"| P["PUT /api/workflows/ID"]
  P --> S["store.js: write temp file,<br/>atomic rename"]
  S --> F[("data/workflows/ID.json")]
```

### 8.2 Execution: from Run button to pixels

```mermaid
flowchart LR
  B["Run button"] -->|"POST /api/runs<br/>workflow JSON + input"| SV["server.js startRun"]
  SV --> RN["new Run, start() not awaited"]
  SV -->|"{ runId }"| B
  RN --> EM["emit(type, node, data)<br/>append to events[]"]
  EM -->|"listeners"| SSE["SSE: data: JSON event"]
  SSE --> ES["EventSource in run.js<br/>dedupes by seq"]
  ES --> RD["reduce(run, event)"]
  RD --> V1["Canvas: node status,<br/>flowing edges"]
  RD --> V2["Trace: rows and timeline"]
  RD --> V3["Memory table, Output tab"]
  EM -->|"every event, appended"| WAL[("data/runs/ID.events.ndjson<br/>write-ahead log")]
  RN -->|"at end"| RUNF[("data/runs/ID.json")]
  WAL -.->|"deleted after the record is written;<br/>recovered as interrupted after a crash"| RUNF
  RN -->|"persistent scope, at end"| MEMF[("data/memory/WORKFLOW_ID.json")]
```

The UI keeps **no run state of its own** beyond what `reduce()` derives from events. A past run is shown by replaying its saved events through the same reducer, which is why live and historical views are identical.

### 8.3 Data flow between nodes

```mermaid
flowchart LR
  inp["Input node<br/>run input text"] -->|"text"| planner["Planner agent"]
  planner -->|"text"| writer["Writer agent"]
  planner -.->|"writeKey: plan"| bb[("Shared memory")]
  researcher["Researcher agent"] -->|"text"| writer
  researcher -.->|"writeKey: notes"| bb
  bb -.->|"{{memory.plan}}, reads"| writer
  writer -->|"text"| critic["Critic agent"]
  critic -->|"text"| gate{"Condition"}
  gate -->|"true: text"| out["Output node<br/>renders template"]
  gate -->|"false: loop edge,<br/>text carried back"| writer
```

Solid arrows carry text along edges; dotted arrows are memory reads/writes. This is the whole data contract: **edges move text, memory moves named values**.

### 8.4 One tool call

```mermaid
flowchart TD
  use["Model emits tool_use name + input"] --> g1{"Granted on this node?"}
  g1 -->|no| deny["permission.denied → error tool_result"]
  g1 -->|yes| g2{"Under maxToolCalls?"}
  g2 -->|no| deny
  g2 -->|yes| g3{"Marked ask?"}
  g3 -->|yes| ask["approval.requested<br/>run waits for the human"]
  ask -->|"denied or 10 min timeout"| deny
  ask -->|approved| exec
  g3 -->|no| exec["tool.call, then run the tool"]
  exec --> t1{"Tool's own checks pass?<br/>host allow-list, sandbox path,<br/>memory key globs"}
  t1 -->|"no, PermissionError"| deny
  t1 -->|"yes"| ok["tool.result ok"]
  t1 -->|"other error"| bad["tool.result error"]
  ok --> back["tool_result block appended<br/>to the conversation"]
  bad --> back
  deny --> back
```

### 8.5 Human approval

```mermaid
sequenceDiagram
  participant Agent as Agent (engine)
  participant Srv as server.js
  participant UI as Browser
  actor Human
  Agent->>Agent: requestApproval, node status waiting, start 10 min timer
  Agent-->>UI: SSE approval.requested (approvalId, tool, input)
  UI->>Human: approval card on the canvas
  Human->>UI: Approve or Deny
  UI->>Srv: POST /api/runs/ID/approvals/APPROVAL_ID
  Srv->>Agent: resolveApproval(approvalId, decision)
  Agent-->>UI: SSE approval.resolved
  Agent->>Agent: continue the tool call, or return a denial to the model
```

---

## 9. Tools, permissions and security

### 9.1 Permission model

Access is **deny-by-default and layered**. A tool call must pass every layer:

| Layer | Question | Where enforced | Default |
|---|---|---|---|
| 1. Grant | Is this tool ticked on this node? | `engine.callTool` | none granted |
| 2. Budget | Under `maxToolCalls`? | `engine.callTool` | 8 (UI creates agents with 6) |
| 3. Approval | Is this tool marked *ask*, or is its MCP server set to `"approval": "always"`? Wait for a human | `engine.requestApproval` | `write_file` (risk `write`) defaults to ask |
| 4. Tool checks | Allowed host? Path inside sandbox? Memory key matches glob? | each tool in `tools.js` | empty list = deny |

Denials never crash the run: the model receives `Permission denied: …` as an error tool result and may adapt, and the denial is recorded as `permission.denied`.

### 9.2 Trust boundaries

```mermaid
flowchart LR
  subgraph untrusted["Untrusted inputs"]
    sites["Other websites open in your browser"]
    modelout["Model output: tool names and arguments"]
    fetched["Content fetched from the web"]
    wfjson["Imported workflow JSON"]
  end
  subgraph proc["Pravah process on 127.0.0.1"]
    origin["Origin check on every POST, PUT, DELETE"]
    perms["Grants, budgets, approvals"]
    guards["Workspace sandbox with symlink check<br/>SSRF guard pinned to the checked address"]
    shape["Shape check on save and run"]
    evalr["Expression evaluator, no eval"]
    keyenv["API key read from env only"]
  end
  sites -->|"foreign Origin, blocked 403"| origin
  modelout --> perms --> guards
  wfjson --> shape --> evalr
  fetched -.->|"becomes prompt text: prompt-injection risk"| modelout
```

### 9.3 Threat table

| Threat | Mitigation | Residual risk |
|---|---|---|
| A web page you visit drives the local server (CSRF) | Server binds `127.0.0.1`; non-GET requests with a foreign `Origin` get 403 | A process on your machine can still call the API (no auth) |
| Model writes outside the workspace | Resolve + `realpath` the deepest existing ancestor; reject `..` and symlink escapes | Anything *inside* `workspace/` is writable once approved |
| Model fetches internal services (SSRF) | Host allow-list; blocks private/loopback/link-local/CGNAT/NAT64 in every spelling; the name is resolved **once** and the socket connects to that checked address (AD-40); every redirect (≤ 3) is checked again the same way | An allowed public host that proxies to internal services is still reachable |
| Imported or hand-edited workflow JSON with wrong types (strings for numbers, unknown enum values, a `settings` string) | `checkShape` on save, import and run: 400 with every problem listed; the editor shows the same messages per node (AD-41) | Fields the shape check does not know are let through (unused) |
| Code injection through conditions | Own parser and evaluator; only whitelisted functions; blocks `__proto__`/`constructor`; regex ≤ 200 chars | Pathological regex could be slow on ≤ 100 KB text (ReDoS) |
| **Prompt injection** via fetched or file content | Tools are opt-in; risky tools can require approval; allow-lists | **Not eliminated.** A fetched page can still try to steer the model. Keep `write_file` on *ask* |
| API key leakage | Key only in server env; never sent to the browser; not in events | Key sits in process memory/env |
| Runaway cost or loops | `maxToolCalls`, tool-loop guard, loop limits, `maxNodeRuns`, per-run **token budget** (`maxRunTokens`), at most `PRAVAH_MAX_RUNS` concurrent runs, tool results clipped to 16 000 chars, Stop button | The budget counts tokens, not money; it is off unless you set it |
| Path/ID injection in the store | IDs must match `^[A-Za-z0-9_-]{1,80}$`; static files confined to `public/`, `shared/`, `docs/` | — |
| Oversized requests | 2 MB body cap, workflow size caps | — |
| An imported workflow starts programs via MCP | MCP servers exist **only** in `mcp.json` on the server; workflow JSON can only *reference* tools by name, and even those must be granted per node | Whoever can edit `mcp.json` can run commands (that is you) |
| An MCP server reads Pravah's secrets | stdio servers get a minimal environment (`PATH`, `HOME`, locale, temp dirs) plus only the variables you list under `env` | An HTTP server sees whatever headers you configure |
| An MCP server lies about a tool being read-only | Set `"approval": "always"` on that server in `mcp.json`: every call to any of its tools waits for a human, and no workflow can switch it off (AD-43) | Without that option, `readOnlyHint` comes from the server and a read-only tool starts *without* approval |
| Prompt injection through MCP tool output | Results are clipped; tools are opt-in per agent; write tools default to *ask* | **Not eliminated**, same as fetched content |
| One account reads another's workflows, runs, memory, documents or files | Every store is reached through `forUser(id)`; live runs, SSE, approvals and cancels check the owner; per-account workspace folder (AD-46) | A bug in a hand-written admin query |
| Session theft / fixation | Random 256-bit token, only its SHA-256 stored; `HttpOnly`, `SameSite=Lax`, `Secure` on https; sliding 30-day expiry; sign out everywhere; disabled accounts lose all sessions (AD-47) | A stolen cookie works until it expires or is revoked |
| OAuth login CSRF / code injection / open redirect | Single-use `state` (10 min), PKCE S256, `nonce`, `iss`/`aud`/`exp`/`email_verified` checks; `returnTo` must be a same-site path | — |
| Forged or replayed payment | Order amount set by the server; Checkout and webhook signatures checked with constant-time compare; one ledger row per order (unique index); paid amount must match (AD-49) | Razorpay keys on the server are as sensitive as the database |
| Spending without credits | Start needs ≥ 1 credit (402); meter after every model call stops the run (AD-48) | One call may overshoot |
| Abuse / brute force | Fixed-window rate limits per IP: sign-in 30/min, run starts 30/min, API 600/min; per-account limit on concurrent runs | Limits are per process (use a shared store when scaling out) |
| Tampering with history | Hash-chained audit log, verifiable by admins (AD-50) | Database superusers can rewrite the whole chain |
| XSS / clickjacking on the hosted site | Strict `Content-Security-Policy` (scripts only from self and Razorpay Checkout), `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy`, HSTS on https; UI builds DOM with `textContent` | `style-src 'unsafe-inline'` remains for inline layout styles |
| One account reads another's data through a shared MCP server that keeps state | Account id in `_meta` on every call; `"access": "admins"` per server; server details admin-only (AD-53) | A stateful server that ignores `_meta` and is left open to everyone **does** leak between accounts: review every server in `mcp.json` |
| Probing for other accounts' objects by id | Every object route answers 404 for ids outside the account; listings and searches are scoped; checked route by route by the security sweep | — |
| Malformed requests used to find internals | Bad JSON, bad URL encoding, bad ids and oversized bodies get 4xx with a plain message; unexpected errors get a generic 500 and are logged server-side with a request id | — |
| Hostile uploaded documents | Text-only types (415 otherwise); 2M chars per document; HTML stripped to text; passages are clearly delimited as sources in the prompt | Prompt injection through a document is **not eliminated** (G8) |

### 9.4 MCP tools

MCP (Model Context Protocol) lets agents use tools from external servers (GitHub, databases, Slack, your own scripts) without new code in Pravah.

```mermaid
sequenceDiagram
  participant F as mcp.json
  participant M as McpManager
  participant S as MCP server
  participant R as Tool registry
  participant E as Engine (agent)
  F->>M: server start or Reload: read config
  M->>S: initialize, then notifications/initialized
  M->>S: tools/list (all pages)
  S-->>M: tools with input schemas and annotations
  M->>R: register mcp__server__tool, risk read or write
  Note over R,E: From here an MCP tool is just a tool: grant, approval, budget, trace, clipping
  E->>R: run(input) for a granted tool
  R->>S: tools/call name + arguments, with timeout and cancel
  S-->>R: content blocks, isError
  R-->>E: text, or an error tool_result
```

| Aspect | Behaviour |
|---|---|
| **Configuration** | `mcp.json` next to the app (or `PRAVAH_MCP_CONFIG`), same shape as other MCP clients: `{"mcpServers": {"name": {"command", "args", "env", "cwd"} or {"url", "headers"}}}`. `${VAR}` is expanded from the server's environment, so tokens can stay out of the file. `"disabled": true` skips a server. `"approval": "always"` makes every call to that server's tools wait for a human, whatever the workflow says (AD-43). `"access": "admins"` limits the server to admin accounts (AD-53). See `mcp.example.json`. |
| **Transports** | stdio (child process, newline-delimited JSON-RPC) and Streamable HTTP (POST, JSON or SSE replies, `Mcp-Session-Id`). Protocol version `2025-06-18`. |
| **Naming** | `mcp__<server>__<tool>`, sanitised to `[A-Za-z0-9_-]`, at most 64 characters, made unique. |
| **Risk** | `annotations.readOnlyHint: true` → `read`; anything else → `write`, which makes the inspector default it to **ask** when you grant it. On an `"approval": "always"` server every tool is `write` and its *ask* box is locked on. |
| **Results** | Text blocks are joined; images and audio are replaced by a short placeholder; `isError: true` becomes a tool error the model can react to. The 16 000-char clipping applies. |
| **Failures** | A server that will not start or crashes shows its error (and last stderr lines) in *Workflow → MCP servers*; the next call reconnects once. A granted tool that is missing at run time emits `tool.unavailable` and a run warning, and the editor warns before you run. |
| **Timeouts and cancel** | 30 s for protocol requests, 60 s per tool call (`timeoutMs` per server). Stop, the token budget or a node failure sends `notifications/cancelled` to the server. |
| **Not supported (yet)** | MCP resources, prompts, sampling, elicitation and roots; OAuth sign-in for remote servers (use a header token instead). Server→client requests other than `ping` are answered "method not found". |

---

## 10. Observability: the trace

All behaviour is observable through one append-only list of events per run (`run.events`). Each has a monotonically increasing `seq`, a time offset `t` in ms, and the node it concerns.

| Event | Emitted when | Key data |
|---|---|---|
| `run.start` / `run.end` | Run begins / finishes | input; status, error, duration, usage, outputs, `warnings`; `recovered: true` on a synthetic end written by crash recovery |
| `memory.init` | Initial memory exists | entries |
| `node.start` | A node begins a pass | `iteration` |
| `node.end` | A node finishes | output (≤ 20 000 chars in the event), duration, usage, `branch`, `truncated` |
| `llm.truncated` | A model reply hit the agent's Max tokens | maxTokens, droppedToolCalls, policy (`warn`/`fail`) |
| `budget.exceeded` | A model call pushed the run past `maxRunTokens` | used, budget |
| `tool.unavailable` | A granted tool is not in the registry at run time (e.g. MCP server down) | tool, reason |
| `node.skip` | No active input / run stopped | reason |
| `node.error` | A node throws | error |
| `condition.eval` | A condition decides | expression or question, result |
| `loop.iteration` | A loop edge is taken | iteration, max, target, ids reset |
| `loop.exhausted` | A loop hit its limit | max, forced port |
| `llm.request` | Before each model call | model, system prompt (≤ 4000), last message, tool names |
| `llm.response` | After each model call | latency, tokens, stop reason, text, tool calls |
| `tool.call` / `tool.result` | Tool executes / returns | tool, input, risk; output (≤ 4000) or error, ms; `chars` and `clippedForModel` when the model got a clipped copy |
| `permission.denied` | Any denial | tool, reason, `kind`: permission, budget or approval |
| `approval.requested` / `approval.resolved` | Human gate | tool, input; approved, reason |
| `memory.read` / `memory.write` | Memory access | keys, `via` (context/tool/output); key, value (≤ 6000), version |

**Truncation:** events clip long text (8000 chars by default, smaller for some fields) to keep the stream light. The engine works with the full text; the *trace* shows clipped copies. Separately, a **tool result handed back to the model** is clipped to 16 000 chars with a note telling the model how much was left out (AD-34); the trace records both sizes.

**Usage accounting:** `run.usage` is updated after **every** model call (not at node end), so it includes calls made by nodes that later failed or were cancelled. That is what the budget is checked against.

---

## 11. Architectural decision log

Format: **Decision** · **Why** · **Rejected alternatives** · **Cost / trade-off** · **How to verify**. Test names refer to `test/engine.test.js`, `test/hardening.test.js`, `test/mcp.test.js`, `test/security.test.js`, `test/server.test.js`, `test/saas.test.js`, `test/rag.test.js` and `test/leak.test.js`.

### Platform and structure

**AD-01 — Few runtime dependencies (was: zero; superseded in part by AD-45)**
- *Why:* little to install, audit or keep patched; the whole tool is readable. The SaaS layer needs a real database, so exactly three vetted packages were added: `pg` (Postgres driver), `@electric-sql/pglite` and `@electric-sql/pglite-pgvector` (embedded Postgres with pgvector for local use and tests). Everything else (router, auth, OAuth, payments, RAG, MCP) is still standard library.
- *Rejected:* Express/Fastify, an ORM, an auth framework (Passport/NextAuth), a bundler, a UI framework.
- *Cost:* hand-written router and static server; no ecosystem middleware.
- *Verify:* `package.json` lists only those three `dependencies`; `npm ci && npm start` works on a fresh clone with no database installed.

**AD-02 — Vanilla ES modules in the browser, no framework, no build step**
- *Why:* edit a file and reload; no toolchain. State is small and event-driven (`store.js` pub/sub).
- *Rejected:* React/Vue + Vite.
- *Cost:* manual DOM construction (`h()` helper); discipline needed to avoid re-rendering forms that hold focus (the inspector deliberately re-renders only on selection change).
- *Verify:* open `public/js/`; no import maps or bundles.

**AD-03 — `shared/` modules run unchanged on server and in the browser**
- *Why:* one definition of "valid workflow", expression semantics and template rendering; the editor's *Valid* badge equals the server's run-start check.
- *Rejected:* duplicating validation, or server-only validation with round trips.
- *Cost:* shared code must stay environment-neutral (no `node:` imports, no DOM).
- *Verify:* test `graph: validation and cycle detection`; `shared/` imports nothing environment-specific.

**AD-04 — A workflow is plain, portable JSON (nodes + edges + settings)**
- *Why:* export/import, diffing, versioning, tests can build workflows as literals.
- *Rejected:* a database schema; a code-first DSL.
- *Cost:* the format is checked by hand-written code (`shared/schema.js`, AD-41) rather than a JSON Schema document.
- *Verify:* Workflow menu → Export JSON; import it back.

### Execution semantics

**AD-05 — Directed acyclic graph, with loops only via explicit loop edges owned by a Condition**
- *Why:* a DAG has a clear start, finish and trace; a loop edge adds iteration with a visible, bounded, explainable semantics (condition + max iterations).
- *Rejected:* arbitrary cycles (can't tell when "done"), a dedicated "Loop" container node (heavier UI), unrolling by hand.
- *Cost:* only condition-gated loops; one loop edge per port.
- *Verify:* tests `loop: repeats the body until the condition passes…` and `loop: validation accepts loop edges but still rejects forward cycles and bad loops`.

**AD-06 — Dead-path elimination: edges are `active`/`inactive` and skips propagate**
- *Why:* branches that aren't taken must not run, and a merge node should run when *any* path reached it.
- *Rejected:* running every node and discarding results; requiring all inputs.
- *Cost:* "run when at least one input is active" means a merge node does not wait for *skipped* branches, but does wait for *pending* ones.
- *Verify:* test `engine: seeded research workflow loops…` (one branch skipped) and the `perspectives` parallel-join test.

**AD-07 — A Condition passes its input text through unchanged**
- *Why:* downstream nodes keep the context (e.g. the critic's feedback) and the loop can carry it back.
- *Rejected:* emitting a boolean.
- *Verify:* test `loop: repeats the body…` asserts the Writer's second prompt contains the critic's text.

**AD-08 — Loop limits end gracefully; plus a run-wide node-execution guard**
- *Why:* hitting the limit is a normal outcome ("best effort after N passes"), not an error. The guard catches nested/accidental loops.
- *Rejected:* failing the run at the limit.
- *Cost:* a workflow can end on a draft the gate never approved; the `loop.exhausted` event and the `Gate` branch make that visible.
- *Verify:* tests `loop: iteration cap exits through the other port…` and `loop: run-wide node-execution guard…`.

**AD-09 — Edges carry text only**
- *Why:* LLMs read and write text; one universal type makes any node connectable to any other and keeps the model simple.
- *Rejected:* typed ports/schemas.
- *Cost:* structured hand-offs need `json(...)`/`json` in expressions or a memory convention; no compile-time type checks.
- *Verify:* `scope.js` `tryParseJson`; expression `json.field`.

**AD-10 — Bounded parallelism per run; one process, one event loop**
- *Why:* model calls are I/O-bound; Promises give parallelism without threads; `maxParallel` (default 4) caps fan-out cost.
- *Rejected:* worker threads/processes per run.
- *Cost:* no cross-run limit; one CPU-heavy tool would block everyone (none exist today).
- *Verify:* test `engine: parallel branches overlap in time and join`.

**AD-11 — Error policy is per workflow: `stop` (default) or `continue`; a run that reached no Output after errors is `failed`**
- *Why:* fail fast by default; allow partial results when branches are independent. Reporting "completed" when nothing succeeded misled users (this was a real bug we fixed).
- *Verify:* test `engine: error stops the run by default and continues when configured`.

### Agents, models and tools

**AD-12 — The engine owns the tool loop; providers only do one request → one response**
- *Why:* permissions, budgets, approvals, memory and tracing happen *between* model calls, so they must live in one place regardless of provider.
- *Rejected:* delegating to a provider SDK's agent loop.
- *Cost:* we implement tool-use plumbing ourselves.
- *Verify:* test `anthropic provider: request shape, tool-use round trip…`.

**AD-13 — A provider-neutral message format (Anthropic content blocks) and an offline Simulator provider**
- *Why:* one internal shape; adding another provider means translating at the edge. The Simulator makes the whole system explorable and testable with no key.
- *Rejected:* a lowest-common-denominator string-only interface (can't express tool use).
- *Cost:* the Simulator is canned behaviour, not intelligence. **The live Anthropic API has not been exercised in this repo**, only a local fake of the Messages API.
- *Verify:* provider test above; set `ANTHROPIC_API_KEY` and run any workflow with a `claude-*` model.

**AD-14 — `temperature` is sent only when the user sets it**
- *Why:* some models reject or ignore it; omitting it uses the model default safely.
- *Verify:* the provider test asserts `temperature` is absent by default.

**AD-15 — Deny-by-default tools, granted per node**
- *Why:* least privilege per agent; a Researcher should not be able to write files.
- *Verify:* tests `engine: ungranted tools are denied` and `engine: a model that calls a tool it was never granted is denied and traced`.

**AD-16 — Human approval is a first-class pause inside the run**
- *Why:* some actions should never be fully autonomous. The node is `waiting`, the run stays alive, and the decision is traced. Timeout (10 min) denies.
- *Rejected:* approving before the run only; failing the run on risky calls.
- *Verify:* tests `write_file requires approval…` and `denied approval is traced…`.

**AD-17 — Denials and tool errors go back to the model, not to the run's failure path**
- *Why:* a refused tool call is information the agent can react to; the budget plus the tool-loop guard bound the retries.
- *Verify:* test `engine: tool-call budget is enforced`.

**AD-18 — Safe expression language instead of `eval`/`Function`**
- *Why:* workflows are data that can be imported from others; running their JavaScript would be remote code execution.
- *Rejected:* `new Function`, `vm`, a JS sandbox library.
- *Cost:* a small, fixed function set (`contains`, `match`, `num`, …).
- *Verify:* test `expr: cannot reach prototypes or call unknown functions`.

**AD-19 — Filesystem tools are confined to `workspace/` (with symlink checks)**
- *Verify:* test `tools: calculator and sandboxed file access` (traversal, absolute path and symlink escapes are rejected).

**AD-20 — `http_fetch`: allow-list + private-address block + redirect re-check**
- *Why:* prevents agents reaching localhost/metadata/internal hosts even if a host is allowed by name.
- *Cost:* DNS-rebinding window (see §12.6).
- *Verify:* test `tools: http_fetch enforces host allow-list and blocks private addresses`.

**AD-35 — MCP servers are configured only in a server-side file, never in workflow JSON**
- *Why:* starting an MCP server means running a program (stdio) or trusting an endpoint (HTTP). Workflows are shareable data; if they could declare servers, importing one would be remote code execution. Workflows only *reference* MCP tools by name, and those still need a grant.
- *Rejected:* servers in the workflow (RCE); adding servers from the browser UI (any page that got past the Origin check, or any local process, could then launch programs).
- *Cost:* adding a server means editing a file and pressing *Reload* — deliberate friction.
- *Verify:* test `server: MCP servers come from the config file only…` (a workflow with `mcpServers` does not start anything).

**AD-36 — MCP tools join the existing tool registry, so every existing control applies unchanged**
- *Why:* grants, approvals, budgets, tracing, truncation and result clipping are enforced in one place (the engine). An MCP tool is just another entry with `source: {type: "mcp"}`; there is no second permission system to get wrong.
- *Rejected:* a separate MCP node type or a separate execution path.
- *Verify:* tests `mcp + engine: …` (three).

**AD-37 — Risk comes from the server's `readOnlyHint`; everything not read-only defaults to human approval**
- *Why:* the MCP spec says tools are assumed to have side effects unless they say otherwise; mapping "not read-only" to *ask* is the safe default.
- *Cost:* the hint is self-reported by the server (see §9.3). Untrusted servers deserve *ask* on every tool.
- *Verify:* test `mcp manager: tools join the registry with risk from annotations…`.

**AD-38 — stdio MCP servers get a minimal environment**
- *Why:* MCP servers are often third-party packages; they should not inherit `ANTHROPIC_API_KEY` or anything else in Pravah's environment. Variables they need are listed explicitly under `env` (with `${VAR}` expansion).
- *Verify:* test `mcp stdio: child gets a minimal environment…`.

**AD-39 — A zero-dependency MCP client implementing only what tool use needs**
- *Why:* keeps AD-01 (no dependencies). Tools are the part of MCP agents need; JSON-RPC over stdio and Streamable HTTP is small.
- *Rejected:* the official SDK (a dependency tree); implementing resources, prompts and sampling now (no UI for them yet).
- *Cost:* no OAuth flow for remote servers; protocol changes must be followed by hand.
- *Verify:* tests `mcp stdio: …` and `mcp http: JSON and SSE replies, session id, auth header`.

**AD-40 — `http_fetch` resolves a name once and connects to exactly that address**
- *Why:* checking a name with one DNS lookup and then letting `fetch` resolve it again leaves a window in which a hostile DNS server answers "public" for the check and "10.0.0.1" for the connection (DNS rebinding, G3). The request now goes through `node:http`/`https` with a custom `lookup` that resolves, rejects the request if **any** answer is private, and hands the socket the address it just checked. TLS still verifies the certificate for the original host name. Redirects go through the same path, hop by hop.
- *Rejected:* `fetch` with a pre-check (the race above); resolving to an IP and requesting `https://<ip>` (breaks TLS host checks and virtual hosting); an outbound proxy (an extra moving part for a local app).
- *Cost:* `accept-encoding: identity` (no compressed bodies); the 100 KB cap is applied while reading, so a larger body is cut, not refused.
- *Verify:* tests `G3 http_fetch: …` (six), including a resolver that answers public then private.

**AD-41 — Workflow JSON is shape-checked on save, import and run, with one message per problem**
- *Why:* imported or hand-edited JSON with `"maxTokens": "2048"` or `"onError": "explode"` used to be stored and then failed somewhere in the middle of a run. `checkShape` (in `shared/`, so the editor and the server agree) checks types, enums and ranges of workflow settings, node config and edges; `validateWorkflow` runs it first. Save, import and run answer 400 with the list; `/api/validate` returns them as validation errors with node ids so the canvas can highlight them. The editor's number fields clamp to the same ranges, so autosave never stores something the server would refuse.
- *Rejected:* JSON Schema plus a validator library (a dependency, and its messages are not written for users); silently coercing values (hides mistakes in imported files).
- *Cost:* the rules live in code; a new config field needs a line in `schema.js`.
- *Verify:* tests `G6 schema: …` (three), `G6 server: …` and `G6 engine: …`.

**AD-42 — Example workflows are offered once per install, tracked in `data/seeds.json`**
- *Why:* seeding only an empty `data/workflows` meant new examples (like *MCP tools demo*) never reached existing installs (G11). Each start writes every example whose id is not in `seeds.json` and records it. An example you deleted is not brought back, and a workflow of yours with the same id is never overwritten. Installs from before tracking are treated as having been offered the original three.
- *Rejected:* a version number for the whole seed set (cannot tell a deleted example from a new one); overwriting examples with newer versions (would destroy your edits).
- *Cost:* improvements to an example you already have do not reach you; delete it and remove its id from `seeds.json` to get the new one.
- *Verify:* tests `G11 seeds: …` (four).

**AD-43 — `"approval": "always"` per MCP server is an operator control the workflow cannot override**
- *Why:* `readOnlyHint` is self-reported (AD-37, G12). Whoever runs Pravah decides in `mcp.json` that a server is not trusted; then every tool of that server is risk `write`, carries `requireApproval`, and the engine asks a human before every call even if the workflow grant says `approval: false`. The inspector shows a locked *always* box and the server panel an *always ask* badge.
- *Rejected:* a per-workflow setting (an imported workflow could turn it off); trusting a server-provided list of safe tools.
- *Cost:* every call of that server waits for you, read-only ones included.
- *Verify:* tests `G12 mcp config: …`, `G12 approval "always": …` and `G12 default servers …`.

**AD-44 — A run's persistent memory is written before its record, and readers wait for that write**
- *Why:* a run showed `completed` a moment before its memory reached disk, so a run started right after could begin without the previous run's memory (seen as a flaky test). The write is now registered before anyone can observe the final status; starting a run of the same workflow and `GET`/`DELETE …/memory` wait for it.
- *Cost:* none measurable; the wait is one small file write.
- *Verify:* test `server: persistent memory is saved at run end and seeds the next run`.

### Memory

**AD-21 — Shared memory is a blackboard with glob-based read/write permissions, versioned, last-write-wins**
- *Why:* agents need a simple way to share named artefacts without coupling to graph wiring.
- *Rejected:* a vector store (premature), CRDTs/transactions (overkill for string values).
- *Cost:* parallel writers to one key race (documented, §7.3).
- *Verify:* tests `engine: memory tools respect per-agent key permissions` and `memory: key globs`.

**AD-22 — Agents have no conversation memory beyond one pass; continuity is explicit (memory + edges + loop carry)**
- *Why:* predictable, inspectable, cheap; nothing hidden accumulates between nodes or loop passes.
- *Rejected:* a persistent per-agent chat history.
- *Cost:* an agent that needs its own earlier answer must write it (`writeKey`) and read it back.
- *Verify:* seeded loop: the Writer reads `{{memory.draft}}` on pass 2.

**AD-23 — Persistent memory is opt-in per workflow; persisted values override seeds; saved unless the run failed**
- *Verify:* test `engine: persisted memory seeds the next run` and the server persistence test.

### Observability and transport

**AD-24 — Event-sourced trace: one append-only event stream; the UI is a reducer over it**
- *Why:* live view, history replay and debugging are the *same code path*; nothing to keep in sync.
- *Rejected:* separate "status" endpoints plus logs.
- *Cost:* the reducer must understand every event type; trace text is clipped.
- *Verify:* open a past run from the Runs tab — it renders identically to live.

**AD-25 — Server-Sent Events, replay on connect**
- *Why:* one-way stream fits; the browser reconnects automatically; replay + `seq` de-duplication makes reconnects safe.
- *Rejected:* WebSockets (bidirectional not needed), polling.
- *Verify:* test `server: SSE replays history for finished runs`.

**AD-26 — Runs live in memory while active; every event is also appended to a write-ahead log; the full record is written once, at the end**
- *Why:* the in-memory `Run` keeps the engine simple and fast; the NDJSON log (one `appendFile` per event, strictly ordered) means a crash never loses the trace. On restart, leftover logs become `interrupted` runs.
- *Rejected:* a database or event store (needs setup); writing the whole record after each event (O(n²) I/O); resuming interrupted runs automatically (would repeat model and tool calls with side effects — re-running is a human decision).
- *Cost:* one small file write per event; lines are not fsynced, so an OS crash or power loss can drop the last few events (a process crash does not). An interrupted run cannot be resumed, only re-run.
- *Verify:* tests `run log: …` (three) and `server: concurrent run cap answers 429; a crashed run is recovered as "interrupted" on restart` (kills the server with SIGKILL mid-run).

**AD-27 — JSON files with atomic replace (write temp, rename)**
- *Why:* readable, diffable, zero setup; rename is atomic so a crash never leaves a half-written file.
- *Cost:* no queries, no concurrent writers, no multi-user.
- *Verify:* `store.js` `write()`.

### Client and security

**AD-28 — Local-only server: bind `127.0.0.1`, reject foreign `Origin` on mutating requests, API key only in server env**
- *Why:* the server can run tools on your machine; a malicious web page must not be able to trigger that.
- *Cost:* no remote use without adding auth.
- *Verify:* tests `server: cross-origin mutating requests are rejected` and `server: static files cannot escape their directories`.

**AD-29 — Snapshot-based undo/redo with coalescing, and debounced autosave**
- *Why:* simple and correct for a JSON document; typing/dragging coalesce into one step per second.
- *Cost:* whole-document snapshots (fine at ≤ 200 nodes).
- *Note:* deleting a workflow cancels its pending autosave (otherwise it was resurrected — a real bug we fixed).

**AD-31 — A cut-off answer is detected; by default it is kept with a warning, optionally it fails the node**
- *Why:* `stop_reason: max_tokens` used to pass silently downstream, so later agents worked from half an answer without anyone knowing. Warning by default keeps exploratory runs useful; `fail` suits pipelines where a partial answer is worse than none.
- *Rejected:* automatically retrying with a bigger limit (hidden cost, may still be cut off); asking the model to "continue" (changes the conversation shape and the cost).
- *Cost:* a per-workflow setting, not per agent.
- *Verify:* tests `truncation: …` (three) and `simulator: honours max tokens like a real model`.

**AD-32 — A tool call that was cut off is never executed**
- *Why:* its input may be incomplete; executing a half-written `write_file` or a truncated URL is worse than not running it.
- *Verify:* test `truncation: a tool call cut off mid-way is never executed`.

**AD-33 — A per-run token budget stops the whole run; a global cap limits concurrent runs**
- *Why:* loops, retries and big models multiply cost. The budget is a hard stop checked after every model call (so it catches the call that crossed it), and it overrides `onError: continue` because it is a cost control, not a node failure. The run cap (`PRAVAH_MAX_RUNS`, default 4) answers 429 instead of queuing so the user sees it immediately.
- *Rejected:* a money budget (prices change per model and over time; tokens are what the API reports); a queue for excess runs (a hidden backlog that runs while you are not looking).
- *Cost:* the budget can be exceeded by at most one model call's tokens (it is checked after the call returns); parallel calls already in flight are aborted.
- *Verify:* tests `budget: …` (two) and `server: concurrent run cap answers 429…`.

**AD-34 — Tool results are clipped before they go back to the model (16 000 chars)**
- *Why:* `read_file` and `http_fetch` may return 100–200 KB; sending all of it costs tokens and can overflow the context. The clipped copy ends with a note asking the model to request a smaller range.
- *Cost:* an agent cannot see past the first 16 000 chars of one result in one call.
- *Verify:* test `tools: large tool results are clipped before they reach the model, and the trace says so`.

**AD-30 — Validation runs twice: live in the editor and again at run start on the server**
- *Why:* the editor is advisory; the server must not trust the client.
- *Verify:* test `engine: invalid workflow fails fast with a clear message`.

### SaaS: accounts, money, knowledge, audit

**AD-45 — Postgres is the only store; PGlite stands in for it when `DATABASE_URL` is unset**
- *Why:* accounts, a credit ledger and payments need transactions and unique constraints; RAG needs vectors and full-text search next to the data so one query can filter by account. Postgres + pgvector does all of it. PGlite is the same Postgres compiled to WASM, so local runs and tests use the real SQL with nothing to install.
- *Rejected:* keep JSON files (no transactions, no isolation guarantees); SQLite + a vector extension (a second SQL dialect to keep in step with production); a separate vector database (a second system to secure and keep consistent with deletes).
- *Cost:* PGlite is single-connection and slower than a server; production must use a Postgres that has pgvector (Supabase, Neon, RDS, Cloud SQL).
- *Verify:* `server/db.js`; tests run on in-memory PGlite (`PRAVAH_DB=memory`); migrations are one ordered list recorded in `schema_migrations`.

**AD-46 — Every request is tied to an account; every query is scoped by `user_id`**
- *Why:* closes G4. A tenant-scoped store (`PgStore.forUser(id)`, `Rag.forUser(id)`) makes "forgot the WHERE clause" impossible in route code: the handler never sees an unscoped store. Run records can only be updated by the account that owns them; live runs, SSE streams, approvals and cancels check ownership; each account gets its own file-tool workspace.
- *Rejected:* row-level security in Postgres (not available in the same way on PGlite, and harder to test); trusting ids from the client.
- *Cost:* admin views need their own explicit queries.
- *Verify:* tests `saas isolation: …` and `rag store: … isolates accounts …`; `rag in runs: …` (another account's agent naming a collection id gets nothing).

**AD-47 — Sign-in is Google OpenID Connect (authorization code + PKCE + nonce), with server-side sessions**
- *Why:* no passwords to store or reset. The ID token comes straight from Google's token endpoint over TLS in exchange for a code bound to our client secret and a PKCE verifier, so its claims are trusted after checking `iss`, `aud`, `exp`, `nonce` and `email_verified` (per OIDC Core §3.1.3.7, signature checking is optional on this path). Sessions are random 256-bit tokens; the database stores only their SHA-256; the cookie is `HttpOnly`, `SameSite=Lax`, `Secure` on https; 30-day sliding expiry; "sign out everywhere" deletes them all.
- *Rejected:* JWT session cookies (cannot be revoked); implicit flow; a third-party auth service (another processor of user data).
- *Cost:* only Google accounts; a development email login exists for local use and is refused when `NODE_ENV=production`.
- *Verify:* test `saas auth: Google sign-in uses PKCE + state + nonce …`; test `saas auth: sign-up grants credits once …` (cookie flags); test `saas auth: API needs a session …`.

**AD-48 — Money is a ledger in integer millicredits, debited after every model call**
- *Why:* 1 credit = ₹1; prices per million tokens differ by model, so a call can cost a fraction of a credit. Integers (1 credit = 1000 mc) avoid float drift. Every change is one `UPDATE users SET balance_mc = balance_mc + Δ` plus one `credit_ledger` row in the same transaction, so the balance always equals the ledger sum. A run needs ≥ 1 credit to start (else 402); the engine's meter charges after each `llm.response` and stops the run with `credits.exhausted` when the balance reaches zero.
- *Rejected:* reserving an estimate up front (estimates are poor for agent loops); charging once at run end (a long run could spend far beyond the balance).
- *Cost:* one call can overshoot the balance (the balance can go slightly negative; the next run is refused).
- *Verify:* tests `saas credits: runs are metered into the ledger …` and `saas credits: running out mid-run stops every node and says why`.

**AD-49 — Payments are Razorpay Orders; credits are added only after a verified signature, exactly once**
- *Why:* the server creates the order (the amount is never taken from the browser). Credits are added on either path: Checkout's handler (HMAC of `order_id|payment_id` with the key secret) or the `payment.captured` / `order.paid` webhook (HMAC of the raw body with the webhook secret). A unique index on the ledger's purchase reference and the `payments.status` transition make the two paths and Razorpay's retries idempotent; the paid amount must match the order.
- *Rejected:* trusting the browser's success callback without a signature; crediting from the webhook only (slower feedback for the user).
- *Cost:* refunds are manual (an admin adjustment plus a refund in the Razorpay dashboard).
- *Verify:* test `saas billing: Razorpay order → checkout signature credits once; webhook is idempotent; bad signatures are refused`.

**AD-50 — The audit log is append-only and hash-chained**
- *Why:* who did what, when and from where, for every sign-in, run, workflow change, upload, purchase and admin action. Each entry stores `prev_hash` and `hash = SHA-256(canonical entry + prev_hash)`; `meta` is hashed with sorted keys because `jsonb` reorders them. Writers are serialised by a transaction-level advisory lock so the chain never forks. Admins can verify the chain from the Account page.
- *Rejected:* plain log lines (editable without trace); an external log service only (still useful as a copy, but not required).
- *Cost:* one serialised insert per audited action (cheap at this scale); someone with database write access can rebuild the whole chain, so ship copies off-box if that matters.
- *Verify:* test `saas audit: editing, deleting or reordering an entry breaks verification`.

**AD-51 — RAG is hybrid retrieval in Postgres: vector + full-text, fused with RRF, then reranked**
- *Why:* vectors miss exact terms (ids, error codes, names); keyword search misses paraphrases. Both run in one database, filtered by account and collection: top 40 by pgvector cosine (HNSW) and top 40 by `ts_rank_cd` on `websearch_to_tsquery`, fused with reciprocal-rank fusion (k = 60), the best 24 reranked by Voyage `rerank-2.5`, adjacent chunks of one document merged and neighbours added for context. Chunks are structure-aware (Markdown headings become a path, ~350 tokens, small overlap) and embedded with that heading path in front ("contextual chunk headers"). Embeddings: Voyage `voyage-4`, 1024 dims, with `input_type` document/query.
- *Rejected:* vector-only search; a hosted vector DB; LLM query rewriting on every search (cost and latency; can be added per agent).
- *Cost:* without `VOYAGE_API_KEY` a local feature-hashing embedder is used and reranking is skipped, so quality is keyword-like; changing embedding model needs a re-index.
- *Verify:* tests `rag chunking: …`, `rag store: hybrid search finds the right passage …`, `rag voyage client: …`.

**AD-52 — Agents use the knowledge base two ways, both permissioned per node**
- *Why:* *auto-retrieve* (node setting `knowledge.autoRetrieve`) searches with the run input before the first model call and adds numbered passages to the system prompt: predictable and cheap. The `knowledge_search` tool lets the model search when and for what it decides, limited to the collections in `permissions.knowledge` (empty = none, `*` = all of the account's). Both emit `rag.retrieve` in the trace and charge embedding/rerank usage to the run.
- *Rejected:* giving every agent all collections (least privilege matters once documents are private).
- *Verify:* test `rag in runs: …` (auto, tool, permission refused, other account sees nothing).

**AD-53 — MCP servers are operator-wide; accounts are identified on every call; servers can be admin-only**
- *Why:* `mcp.json` starts processes on the server, so it stays an operator file (AD-35). One server process serves every account, so a server that keeps state could hand one account's data to another. Two controls: every `tools/call` carries the caller's account id in `_meta` (`"pravah/account"`) so a server can keep accounts apart (the demo server keeps notes per account), and `"access": "admins"` in `mcp.json` limits a server to admin accounts' agents (its tools are hidden from everyone else and refused at call time). Server commands, URLs and errors are visible only to admins, and only admins can reload.
- *Rejected:* one process per account (cost and process count grow with accounts); trusting every server to be stateless.
- *Cost:* a stateful server that ignores `_meta` must be set to `"access": "admins"`, or it leaks between accounts. No per-account MCP servers yet (each account bringing its own remote MCP server with OAuth is the next step).
- *Verify:* tests `sweep mcp: …` and `saas audit: … admin guards`.

---

## 12. System design

### 12.1 Requirements

**Functional:** visual graph editing; per-agent model, tools, permissions and memory; conditional branching and bounded loops; parallel execution; shared and persistent memory; human approvals; live trace and run history; import/export; offline demo mode.

**Non-functional:**

| Quality | Target | How it is met |
|---|---|---|
| Responsiveness | UI never blocks on a run | Run is async; SSE streaming; reducer-driven UI |
| Safety | Agents can't exceed their grants | Layered deny-by-default checks (§9) |
| Debuggability | Every decision visible | Event-sourced trace (§10) |
| Portability | Run anywhere Node ≥ 20 runs | Zero dependencies, JSON files |
| Testability | Engine testable without a model | Provider injection + Simulator; ~100 tests on in-memory Postgres (PGlite), run in CI on Node 20 and 22 |
| Durability | Nothing a run did is lost on a crash | Atomic JSON writes for records; an append-only write-ahead log per in-flight run, recovered as `interrupted` on restart |
| Cost control | A run cannot spend without limit | Per-run token budget, concurrent-run cap, tool-result clipping, truncation warnings |

### 12.2 Deployment

A **single Node process** serving the landing page, the app, REST and SSE on `127.0.0.1:4710` (env `HOST`, `PORT`). State lives in Postgres (`DATABASE_URL`) or, without it, in embedded PGlite under `./data/pg`; in-flight runs keep a write-ahead log in `./data/wal` (env `PRAVAH_DATA`). At most 4 concurrent runs overall (env `PRAVAH_MAX_RUNS`) and 2 per account; agents' file tools are sandboxed in `./workspace/<account id>` (env `PRAVAH_WORKSPACE`). For a hosted deployment, put it behind a TLS-terminating proxy, set `PUBLIC_URL=https://…` (Secure cookies, HSTS, OAuth redirect) and `PRAVAH_TRUST_PROXY=1`. See §15.

### 12.3 Concurrency model

- **One event loop.** All scheduling and memory access happen on one thread, so there are no data races inside a process; ordering between parallel agents is determined by when their I/O completes.
- **Each `Run` is an independent object** with its own memory, edge states and `AbortController`. Runs share only the server's `runs` map and the file store.
- **Parallelism inside a run** is bounded by `maxParallel` (default 4). There is **no global cap across runs**.
- **Cancellation** propagates through one `AbortSignal` to in-flight model calls and `fetch`.

### 12.4 Limits (as implemented)

| Limit | Value | Where |
|---|---|---|
| Nodes / edges per workflow | 200 / 600 | `server.js` |
| Request body | 2 MB | `server.js` |
| Parallel nodes per run | `maxParallel`, default 4 | engine |
| Tool calls per agent | `maxToolCalls`, default 8 (UI agents: 6); tool loop stops at `maxToolCalls + 2` turns | engine |
| Loop iterations | 3 default, 20 max per loop edge; `maxNodeRuns` 500 per run | `graph.js`, engine |
| Shared memory value / key | 200 000 chars / 120 chars | `memory.js` |
| Memory injected into context | 6000 chars per key | engine |
| `http_fetch` | 100 KB body, 10 s timeout, ≤ 3 redirects, one DNS lookup per hop | `tools.js` |
| Workflow fields | `maxParallel` 1–64, `maxTokens` 1–128 000, `temperature` 0–1, `maxToolCalls` 0–50, names ≤ 120 chars, prompts ≤ 100 000 chars | `schema.js` |
| MCP | 30 s per protocol request, 60 s per tool call (`timeoutMs`), 3 s wait for servers at startup (they keep connecting after), 20 pages of `tools/list` | `mcp.js` |
| File read / write | 200 KB | `tools.js` |
| Expression / regex length | 2000 / 200 chars | `expr.js` |
| Provider retries | 3, waits 0.8 s, 1.6 s, 3.2 s, on 429/529/5xx | `providers.js` |
| Approval wait | 10 min, then denied | engine |
| Token budget per run | `settings.maxRunTokens`, off by default; checked after every model call | engine |
| Concurrent runs | 4 (env `PRAVAH_MAX_RUNS`), then HTTP 429 | `server.js` |
| Tool result handed to the model | 16 000 chars, then clipped with a note | engine |
| Runs kept in RAM | latest 100 finished ones (live runs are never evicted); history list shows ≤ 50 | `server.js` |
| SSE keep-alive | comment ping every 15 s | `server.js` |
| Concurrent runs per account | 2 (env `PRAVAH_MAX_RUNS_PER_USER`), then 429 | `server.js` |
| Rate limits per IP | sign-in 30/min, run starts 30/min, API 600/min (`PRAVAH_AUTH_RATE`, `PRAVAH_RUN_RATE`, `PRAVAH_API_RATE`) | `server.js` |
| Credits to start a run | ≥ 1 credit, else 402 | `credits.js` |
| Sessions / OAuth state | 30 days sliding / 10 min, single use | `auth.js` |
| Knowledge base | 50 collections per account, 500 documents per collection, 2M chars per document, 6 MB upload body, text types only | `rag.js`, `server.js` |
| Retrieval | 40 vector + 40 keyword candidates, RRF k = 60, rerank top 24, `k` 1–20 passages | `rag.js` |

### 12.5 Failure modes

| Failure | What happens | Recovery |
|---|---|---|
| Model API 429/5xx | Retried 3× with backoff, then `node.error` | Re-run; fix key/limits |
| Missing API key | Node fails immediately with a clear message; the editor warns before you run | Set `ANTHROPIC_API_KEY` or use the Simulator |
| Tool throws | Error `tool_result` to the model; traced | Agent may retry or answer without it |
| MCP server won't start / crashes | Status *error* with the reason and last stderr lines in *Workflow → MCP servers*; its tools disappear from the registry until reconnect; a call reconnects once | Fix the command or config, press *Reload* |
| Granted MCP tool missing at run time | `tool.unavailable` + run warning; the agent runs without it; the editor warns beforehand | Reconnect the server or remove the grant |
| Tool denied / over budget | Error `tool_result`; `permission.denied` | Adjust grants |
| Browser tab closed mid-run | Run keeps going on the server; reopen and pick it in **Runs** (live runs are listed) | — |
| Browser SSE drops | `EventSource` reconnects; server replays; `seq` de-dupes | Automatic |
| Nobody answers an approval | Auto-denied after 10 min | Re-run |
| **Server restart / crash** | In-flight runs stop. On the next start they appear in **Runs** as `interrupted`, with their trace up to the crash. Workflows and finished runs are unaffected | Re-run (interrupted runs are never resumed automatically, so no tool call is repeated behind your back) |
| Disk write fails | Logged; the run result stays available from RAM; the write-ahead log is kept, so the next start rebuilds the record with its real outcome | Fix disk |
| Model hits Max tokens | `llm.truncated`; partial answer kept with a warning (or node fails with `onTruncation: fail`) | Raise the agent's Max tokens |
| Token budget exceeded | `budget.exceeded`; all in-flight nodes aborted; run `failed` | Raise the budget or make the workflow cheaper |
| Too many runs at once | `POST /api/runs` answers 429 with the limit | Wait, Stop a run, or raise `PRAVAH_MAX_RUNS` |
| Corrupt JSON file | Skipped in listings (a direct `GET` of it errors) | Delete the file |
| Workflow with wrong types saved, imported or run | 400 listing every problem; nothing is stored; a stored one that went bad fails at run start with the same messages | Fix the fields named in the message |

### 12.6 Known gaps and risks (be aware of these)

| # | Gap | Impact | Suggested fix |
|---|---|---|---|
| ~~G1~~ | **Fixed** (AD-26): write-ahead log + recovery as `interrupted` | — | Remaining: no fsync, so a power loss can drop the last few events |
| ~~G2~~ | **Fixed** (AD-31, AD-32): truncation is detected, warned or failed; cut-off tool calls are not run | — | — |
| ~~G3~~ | **Fixed** (AD-40): one lookup per hop, the socket connects to the checked address | — | — |
| ~~G4~~ | **Fixed** (AD-46, AD-47): Google sign-in, server-side sessions, per-account scoping | — | Remaining: no 2FA beyond what the Google account has; no organisations/teams yet |
| ~~G5~~ | **Fixed** (AD-33): per-run token budget, concurrent-run cap | — | Remaining: the budget is **off unless set**, counts tokens not money, and can overshoot by one call |
| ~~G6~~ | **Fixed** (AD-41): shape check on save, import and run | — | Remaining: unknown fields are let through, not reported |
| ~~G7~~ | **Fixed** (AD-34): tool results clipped to 16 000 chars for the model | — | Remaining: a fixed limit; no summarisation |
| G8 | Prompt injection through fetched content is mitigated, not solved | Agent could be steered by hostile pages | Keep write tools on *ask*; keep host allow-lists tight |
| G9 | Live Anthropic API not exercised in this repo | Wire format is tested against a fake only | Run one real workflow with a key before relying on it |
| G10 | Parallel writers to one memory key race | Non-deterministic final value | Use `append` or separate keys; or add compare-and-set |
| ~~G11~~ | **Fixed** (AD-42): examples are offered once per install | — | Remaining: updates to an example you already have are not delivered |
| G12 | **Partly fixed** (AD-43): `"approval": "always"` per server. Still: only tools are supported; no OAuth for remote servers; without the option `readOnlyHint` is trusted for the approval default | Some servers' features are unusable; an untrusted server needs the option set | Add resources/prompts when there is UI for them; OAuth |

### 12.7 Scale-out path (not built; for planning)

If this ever needs to be multi-user or hosted, the seams already exist: the engine is a pure function of (workflow, input, providers, tools, memory) and emits events.

```mermaid
flowchart LR
  user(["Users"]) --> auth["Auth proxy"]
  auth --> api["Stateless API servers"]
  api -->|"enqueue run"| q[("Run queue")]
  q --> w1["Worker: Run engine"]
  q --> w2["Worker: Run engine"]
  w1 -->|"append events"| ev[("Event store")]
  w2 -->|"append events"| ev
  ev -->|"tail for SSE"| api
  api --> db[("Database:<br/>workflows, runs, memory")]
  w1 --> llm["Model providers"]
  w2 --> llm
  w1 --> sb["Per-run tool sandbox<br/>container or microVM"]
```

What would change: file store → database; in-memory `Run` + SSE → worker + event store + tailing SSE; one shared `workspace/` → per-run sandbox; add authentication, per-tenant quotas and secrets management. What would **not** change: the workflow JSON, `shared/` validation, the event vocabulary, the reducer, and the engine's scheduling semantics.

### 12.8 Extension points

| To add… | Touch | Notes |
|---|---|---|
| A **model provider** | `providers.js`: implement `complete()`, register in `providerFor` and `MODELS` | Keep the Anthropic content-block shape |
| A **tool** (preferred) | Write or install an **MCP server** and list it in `mcp.json` | No Pravah code changes; see `examples/mcp/demo-server.mjs` for a 100-line one |
| A **built-in tool** | `tools.js`: `add({ name, risk, description, input_schema, run })` | Enforce your own checks and throw `PermissionError` for denials; it then appears in the inspector automatically |
| A **node type** | `graph.js` (`NODE_TYPES`, validation), `engine.executeNode`, `canvas.js`, `inspector.js`, `palette.js` | Decide how it resolves outgoing edges |
| An **expression function** | `expr.js` `CONDITION_FUNCTIONS` | Pure functions only |
| A **trace event** | Emit via `run.emit`; add a case in `run.js` `reduce` if it affects state, and in `panels.js` `summarize` | |

---

## 13. Review checklist: make sure of these

Tick these off to be confident the architecture holds. "Auto" items are covered by `npm test`; "Manual" items you can check in a few minutes.

### Correctness of execution
- [ ] **Auto** — Branches not taken never run, and merges run when any input is active (`seeded research…`, `parallel branches…`).
- [ ] **Auto** — A loop repeats until the condition passes and hands feedback back (`loop: repeats the body…`).
- [ ] **Auto** — A loop at its limit exits through the other port instead of failing (`loop: iteration cap…`).
- [ ] **Auto** — Nodes outside a loop body run exactly once (`loop: nodes outside the loop body…`).
- [ ] **Auto** — Stop cancels in-flight work, including mid-loop (`cancel aborts…`, `loop: honours cancel…`).
- [ ] **Auto** — A failed run is never reported as completed when nothing reached an Output (`error stops the run…`).

### Agent start and end
- [ ] **Manual** — Run any workflow, open **Trace**, expand an agent's `llm.request`: confirm the system prompt contains your template *and* a "# Shared memory" section for keys in `reads`.
- [ ] **Manual** — Set an agent's **Max tool calls** to 0 and give it the calculator: the trace shows `permission.denied` (budget) and the agent still ends normally.
- [ ] **Auto** — An agent ends normally only when the model answers without tool calls; the tool-loop guard prevents infinite loops (`tool-call budget…`).
- [ ] **Auto** — A cut-off answer is flagged and warned (or fails the node), and a cut-off tool call is never run (`truncation: …`).
- [ ] **Manual** — Set an agent's **Max tokens** to 20 and run: the node shows ⚠ cut off, the Issues filter shows `llm.truncated`, the Output tab shows a warning.

### Memory
- [ ] **Auto** — Memory is shared, versioned and attributed (`seeded research…` checks `writtenBy`).
- [ ] **Auto** — Read/write key permissions are enforced (`memory tools respect per-agent key permissions`).
- [ ] **Auto** — Persisted memory feeds the next run (`persisted memory seeds the next run`, `server: persistent memory…`).
- [ ] **Manual** — Run a loop workflow and open the **Memory** tab: `draft` shows a higher version than 1 after a second pass.
- [ ] **Manual** — Decide whether last-write-wins is acceptable for your parallel agents (G10).

### Safety and security
- [ ] **Auto** — Ungranted tools, budgets, approvals, sandbox escapes and SSRF targets are all rejected (see AD-15…AD-20).
- [ ] **Auto** — MCP tools obey the same grants, approvals and clipping; a workflow cannot start MCP servers; MCP child processes do not see Pravah's secrets (AD-35…AD-38).
- [ ] **Manual** — Copy `mcp.example.json` to `mcp.json`, press *Reload* in *Workflow → MCP servers*: `demo` is green with 3 tools. Grant `notes_add` to an agent and confirm it starts as *ask*.
- [ ] **Auto** — `http_fetch` connects only to the address it checked; rebinding, private answers and bad redirects are refused (`G3 http_fetch: …`).
- [ ] **Auto** — Workflows with wrong types are refused on save, import and run with a list of problems (`G6 …`).
- [ ] **Auto** — New examples reach existing installs; deleted or edited ones are left alone (`G11 seeds: …`).
- [ ] **Auto** — `"approval": "always"` makes every call of that server wait for a human, whatever the grant says (`G12 …`).
- [ ] **Manual** — Decide, per MCP server, whether you trust its read-only claims; if not, set `"approval": "always"` on it in `mcp.json` (G12).
- [ ] **Manual** — With the `demo` server connected, run the *MCP tools demo* example: `text_stats` runs, `notes_add` waits for your approval, `notes_list` shows the note.
- [ ] **Auto** — Cross-origin POSTs get 403 and static files cannot escape their folders (`server: …`).
- [ ] **Manual** — Confirm the server is bound to `127.0.0.1` (startup banner) and you are not port-forwarding it.
- [ ] **Manual** — Accept or mitigate G8 (prompt injection, including through uploaded documents) for your threat model.
- [ ] **Auto** — Pages and APIs need a session; accounts cannot see each other's data; admin routes refuse non-admins (`saas auth: …`, `saas isolation: …`, `saas audit: …`).
- [ ] **Auto** — Google sign-in uses PKCE, single-use state and nonce; bad audience or nonce is refused (`saas auth: Google sign-in uses PKCE …`).
- [ ] **Auto** — Payments credit exactly once through Checkout and webhook; forged signatures are refused (`saas billing: …`).
- [ ] **Auto** — The audit chain detects edits and deletions (`saas audit: editing, deleting …`).
- [ ] **Auto** — Every route's sign-in, admin and same-origin rules, cross-account access to every object, the per-account file sandbox, error bodies, static paths, headers, sessions, payments and rate limits (`sweep …` in `test/leak.test.js`; the route list is read from `server.js`, so new routes are covered automatically).
- [ ] **Manual** — For each server in `mcp.json`: does it keep state or hold credentials? If it does not separate accounts by `_meta["pravah/account"]`, set `"access": "admins"` on it.
- [ ] **Manual** — In production: `NODE_ENV=production`, `PUBLIC_URL` on https, `PRAVAH_DEV_LOGIN` unset, Razorpay webhook secret set, `PRAVAH_ADMIN_EMAILS` set to your own address only.

### Operations
- [ ] **Auto** — A server killed mid-run comes back with that run listed as `interrupted`, trace intact (`server: … crashed run is recovered…`).
- [ ] **Manual** — Start the *Tools with human approval* workflow, leave the approval card open, stop the server with Ctrl-C and start it again: **Runs** shows the run as *Interrupted*.
- [ ] **Auto** — The token budget stops the run, even with `onError: continue` (`budget: …`); a 5th concurrent run gets 429.
- [ ] **Manual** — Set **Token budget per run** to 600 on the research loop and run it: it stops with *Token budget exceeded* and `budget.exceeded` in the trace.
- [ ] **Manual** — With no `ANTHROPIC_API_KEY`, switch an agent to a `claude-*` model: the editor warns, and a run fails with a clear message.
- [ ] **Manual (needs a key)** — Run one workflow on a real Claude model end to end (G9).

**One-line verification:**

```bash
npm test      # engine, loops, tools, memory, provider wire format, server security
```

---

## 14. Glossary and file map

| Term | Meaning |
|---|---|
| **Workflow** | The saved graph: nodes, edges, settings, seed memory |
| **Run** | One execution of a workflow with an input; an object with status, events, memory |
| **Node / edge** | A step / a connection that carries text |
| **Port** | A connection point; Conditions have `true` and `false` output ports |
| **Active / inactive edge** | Whether the source finished and (for conditions) that branch was taken |
| **Pass / iteration** | One execution of a node; loops cause more than one |
| **Loop edge** | A backward edge from a Condition port to an upstream node, with a max |
| **Loop carry** | The condition's text handed to the loop target on the next pass |
| **Grant** | A tool ticked on an agent node |
| **Approval** | A human decision that gates one tool call |
| **Blackboard** | The shared key/value memory |
| **Event / trace** | The append-only record of everything a run did |
| **Simulator** | The offline model provider used for demos and tests |

```text
shared/   expr.js  graph.js  schema.js  scope.js   used by server and browser
server/   server.js  engine.js  providers.js  tools.js  memory.js  store.js  runlog.js  mcp.js  seeds.js
          db.js (Postgres/PGlite + migrations)  pgstore.js (tenant-scoped store)  auth.js (Google OIDC, sessions)
          credits.js (pricing, ledger, Razorpay)  audit.js (hash-chained log)  rag.js (chunking, embeddings, hybrid search)  ragtools.js
public/   landing.html  login.html  index.html (the app, /app)  account.html  knowledge.html  how-it-works.html
          css/ (app site landing login how)  js/ (main store canvas inspector panels run topbar palette util api
          site landing login account knowledge how)
docs/     ARCHITECTURE.md                      this document (also rendered at /how-it-works.html)
test/     engine.test.js  hardening.test.js  mcp.test.js  security.test.js  server.test.js  docs.test.js
          saas.test.js (auth, tenancy, credits, payments, audit)  rag.test.js (chunking, retrieval, agents)
          leak.test.js (security sweep: every route, cross-account leaks, sandbox, errors, headers, sessions)  helpers.js
examples/ mcp/demo-server.mjs                  a zero-dependency MCP server to try MCP offline
mcp.example.json                               template for mcp.json (your MCP servers; git-ignored)
.github/  workflows/ci.yml                     npm test on Node 20 and 22
data/     pg/  wal/                            embedded database (when no DATABASE_URL) and live-run write-ahead logs
workspace/<account>/                           the only place an account's agent file tools can touch
```

---

## 15. SaaS layer: accounts, credits, knowledge and audit

Pravah runs as a hosted, multi-tenant product: people land on the marketing page, sign in with Google, get free credits, build and run multi-agent workflows on Claude, upload documents for retrieval, and buy more credits with Razorpay. Everything they and the system do lands in a tamper-evident audit log.

### 15.1 Components

```mermaid
flowchart LR
  visitor(["Visitor"]) --> landing["Landing page /"]
  landing --> login["/login"]
  login -->|"OIDC + PKCE"| google["Google accounts"]
  google -->|"code"| authmod["auth.js<br/>sessions"]
  authmod --> app["App /app<br/>editor, runs"]
  app --> api["REST + SSE<br/>server.js"]
  api --> scoped["PgStore.forUser<br/>Rag.forUser"]
  api --> engine["Run engine"]
  engine -->|"meter each call"| creditmod["credits.js<br/>ledger"]
  engine --> claude["Claude API"]
  engine --> mcpsrv["MCP servers"]
  engine -->|"knowledge_search<br/>auto-retrieve"| ragmod["rag.js<br/>hybrid search"]
  ragmod --> voyage["Voyage AI<br/>embed + rerank"]
  account["/account"] -->|"orders"| creditmod
  creditmod <-->|"Orders, Checkout,<br/>webhook"| razorpay["Razorpay"]
  scoped --> pgdb[("Postgres + pgvector")]
  creditmod --> pgdb
  ragmod --> pgdb
  api -->|"every action"| auditmod["audit.js<br/>hash chain"]
  auditmod --> pgdb
```

### 15.2 Data model (SaaS tables)

```mermaid
erDiagram
  USERS ||--o{ SESSIONS : has
  USERS ||--o{ WORKFLOWS : owns
  USERS ||--o{ RUNS : owns
  USERS ||--o{ CREDIT_LEDGER : has
  USERS ||--o{ PAYMENTS : makes
  USERS ||--o{ AUDIT_LOG : about
  USERS ||--o{ RAG_COLLECTIONS : owns
  RAG_COLLECTIONS ||--o{ RAG_DOCUMENTS : contains
  RAG_DOCUMENTS ||--o{ RAG_CHUNKS : "split into"
  USERS {
    text id PK
    text email UK
    text google_sub UK
    text role
    bigint balance_mc
    bool disabled
  }
  CREDIT_LEDGER {
    bigint id PK
    bigint delta_mc
    bigint balance_mc
    text kind
    text ref
  }
  PAYMENTS {
    text order_id PK
    text pack_id
    int amount
    text status
  }
  AUDIT_LOG {
    bigint id PK
    text action
    jsonb meta
    text prev_hash
    text hash
  }
  RAG_CHUNKS {
    text id PK
    text heading
    text content
    vector embedding
    tsvector tsv
  }
```

### 15.3 Sign-in

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Pravah
  participant G as Google
  B->>S: GET /auth/google?returnTo=/app
  S->>S: store state, PKCE verifier, nonce (10 min, single use)
  S-->>B: 302 to Google (code_challenge S256, nonce, state)
  B->>G: consent
  G-->>B: 302 /auth/google/callback?code&state
  B->>S: callback
  S->>S: consume state (unknown or reused: refuse)
  S->>G: POST token (code, verifier, client secret)
  G-->>S: id_token
  S->>S: check iss, aud, exp, nonce, email_verified
  S->>S: upsert user (new: grant free credits, seed examples), create session
  S-->>B: Set-Cookie pravah_session (HttpOnly, SameSite=Lax, Secure) and 302 returnTo
```

### 15.4 Credits and payments

| Item | Value |
|---|---|
| Unit | 1 credit = ₹1 of model usage; stored as integer millicredits |
| Free credits | `PRAVAH_SIGNUP_CREDITS` (default 50) on first sign-in |
| Packs | Starter ₹499 → 500 · Builder ₹1,999 → 2,200 · Scale ₹7,999 → 9,600 (`credits.js`) |
| Model rates | Credits per 1M input / output tokens per model (`DEFAULT_PRICING`, override with `PRAVAH_PRICING_JSON`); shown on the landing page from `/api/public/config` |
| Knowledge | Embedding and reranking tokens are charged too |

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Pravah
  participant R as Razorpay
  B->>S: POST /api/billing/orders {packId}
  S->>R: create order (amount from the pack, never from the browser)
  S-->>B: order id, key id
  B->>R: Checkout (UPI, card, netbanking)
  R-->>B: payment id, signature
  B->>S: POST /api/billing/confirm
  S->>S: HMAC(order|payment) matches? credit once
  R->>S: webhook payment.captured (HMAC of body)
  S->>S: already credited: no-op
```

### 15.5 Advanced RAG pipeline

```mermaid
flowchart LR
  upload["Upload<br/>text, md, html, csv, json"] --> norm["Normalise<br/>strip HTML"]
  norm --> chunk["Chunk by headings<br/>~350 tokens, overlap"]
  chunk --> ctx["Prefix title and<br/>heading path"]
  ctx --> emb["Embed<br/>voyage-4, 1024 dims"]
  emb --> store[("rag_chunks<br/>vector + tsvector")]
  query(["Agent query"]) --> qemb["Embed query"]
  qemb --> vec["Top 40 by cosine<br/>HNSW"]
  query --> kw["Top 40 by ts_rank_cd<br/>websearch syntax"]
  store --> vec
  store --> kw
  vec --> rrf["Reciprocal rank fusion"]
  kw --> rrf
  rrf --> rerank["Rerank top 24<br/>rerank-2.5"]
  rerank --> expand["Merge adjacent,<br/>add neighbours"]
  expand --> cite["Passages S1..Sn<br/>to the agent"]
```

### 15.6 Configuration

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres with pgvector. Unset: embedded PGlite in `data/pg` (`PRAVAH_DB=memory` for a throwaway one) |
| `PUBLIC_URL` | Public origin, e.g. `https://pravah.example.com`; https turns on Secure cookies and HSTS |
| `HOST`, `PORT`, `PRAVAH_TRUST_PROXY` | Bind address and port; trust `X-Forwarded-For` behind a proxy |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in. Redirect URI: `<PUBLIC_URL>/auth/google/callback` |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Payments. Webhook URL: `<PUBLIC_URL>/api/billing/webhook` (events `payment.captured`, `order.paid`, `payment.failed`) |
| `VOYAGE_API_KEY` | Embeddings and reranking; without it a local embedder is used and reranking is off |
| `ANTHROPIC_API_KEY` | Claude models |
| `PRAVAH_ADMIN_EMAILS` | Comma-separated admin emails |
| `PRAVAH_SIGNUP_CREDITS`, `PRAVAH_PRICING_JSON` | Free credits; per-model price overrides |
| `PRAVAH_DEV_LOGIN=1` | Email-only sign-in for local development (refused in production) |
| `PRAVAH_LOG=off` | Silence the JSON request log (one line per request with id, user, status and time) |
