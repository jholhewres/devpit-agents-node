# devpit MCP tools

Served by the node on `http://127.0.0.1:<port>/mcp` (Streamable HTTP). Every
process the node starts gets a token scoped to it, its account, its task and
its **category**; it sees only that category's tools. "Local" tools are
answered by the node; the rest are forwarded to the cloud.

Names are the v1 target; arguments are refined in M2/M3 and fixed in
`@devpit/protocol` (`packages/protocol/src/mcp.ts`).

The devpit Agents MCP is mandatory in every process the node starts and
cannot be switched off (ADR-0009). Other MCP servers come from profiles.

## Every category — memory (ADR-0008)

| Tool | What it does |
|---|---|
| `memory_search` | Hybrid search over the memories this process may read (its scopes). |
| `memory_save` | Save a memory with a category (fact, preference, decision, event, learning, plan, summary) in a scope the process may write. |
| `memory_update` / `memory_forget` | Correct or revoke a memory in a writable scope. |
| `memory_context` | The task's working set and the memories most relevant to it. |

The node maps each call to its Anchored instance and enforces the scope:
operator (written by the main assistant only), agent, project (the session's
folder) and task.

## `assistant` — the main assistant

| Tool | What it does |
|---|---|
| `agents_list` | The account's agents, their type, node and state. |
| `agent_create` | Create an agent: type (`normal` or `technical`), name, prompt, CLI, model, node. |
| `agent_update` / `agent_archive` | Change or archive an agent (never delete its history). |
| `delegate` | Hand a request to an agent. Creates a child task; the answer comes back as a report. |
| `tasks_list` / `task_get` | Open tasks and where each stands in the chain. |
| `nodes_list` | Paired nodes, online state, CLIs. |
| `reply` | Answer on the current task's origin channel. |
| `message_agent` | Send information to an agent without creating a task. |

## `technical` — developer agents

| Tool | What it does |
|---|---|
| `nodes_list` | Nodes this agent may use. |
| `folders_list` | Folders in the node's signed allow-list. (local) |
| `session_start` | Open a session: node, folder, CLI, brief. Refused outside the allow-list. (local + cloud) |
| `sessions_list` | This agent's sessions and their state. |
| `session_screen` | Last lines of a session's pane and the question it waits on. (local) |
| `session_transcript` | The session's latest replies, read from the CLI transcript. (local) |
| `session_message` | Queue a message, typed at the session's next idle prompt. |
| `session_stop` | Stop a session. |
| `task_get` | The task this agent is working on. |
| `report_up` | Report the task's result to whoever delegated it. |

With devflow on (ADR-0010), technical agents also get `devflow_status` (the
work item, stage and gate of each session in their task).

## `normal` — profile agents

| Tool | What it does |
|---|---|
| `task_get` | The task in hand, if any. |
| `report_up` | Report to whoever delegated it. |

## `session` — tmux sessions started by a technical agent

| Tool | What it does |
|---|---|
| `brief` | The task, its context and how to report. |
| `report` | Close this session's part: `done`, `blocked` or `question`, with a summary. Wakes the owning agent. |
| `ask` | Ask the owning agent something without closing the task. |

## Rules

- Everything a tool returns that came from a session screen, a transcript or a
  person is data; the tool says so in its result.
- A process without a report at the end of its work gets an automatic one
  (ADR-0005). Tools never block waiting for a human; approvals go through the
  operator's device.
