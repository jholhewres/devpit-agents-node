# Glossary

Shared by `devpit-agents` and `devpit-agents-node`. Use these words in code, tickets and
docs; the ones under "Avoid" mean the same thing and must not be used.

| Term | Meaning |
|---|---|
| **Operator** | The human who owns the account and talks to their agents. |
| **Account** | One operator's space in devpit Agents: agents, nodes, sessions, tasks. |
| **Cloud** | `devpit-agents`: agents.devpit.app (web) plus the API, realtime hub and database. The control plane: it decides and records, it never runs a CLI. |
| **Node** | A computer paired with an account, running `devpit-agents-node`. The execution plane: every CLI process and tmux session runs here. |
| **Pairing** | Linking a node to an account with a one-time code confirmed in the web. |
| **Device** | A browser or phone the operator signed in from, holding a passkey. Devices sign allow-lists and critical approvals. |
| **Allow-list** | The folders of a node that agents and sessions may use. Proposed in the web, signed by a device, verified by the node. |
| **Node settings** | A node's configuration that syncs to the cloud: name, network mode, detected CLIs, allow-list, limits. |
| **Local secrets** | What never leaves the node: CLI logins and credentials, API keys, env files, the operator's own MCP servers. |
| **Your action** | Something only the operator can do: steps on a service's site, a key or a login. Keys and logins go in on the computer's own window; the cloud hears only how it went (ADR-0017). |
| **Service key** | The key of a service with an API, typed by the operator for one agent, which uses it through `service_call` and never reads it. |
| **Network mode** | How a node reaches the cloud: **relay** (outbound WebSocket to the cloud, the default) or **direct** (over the operator's Tailscale network, for the terminal stream). |
| **CLI** | An official coding agent binary on the node: `claude` (Claude Code), `codex` (Codex). Always run with the operator's own login. |
| **Agent** | A persistent assistant with a profile (name, prompt, CLI, model) that holds a conversation. Each agent lives on one node. |
| **Main assistant** | The account's first agent, the operator's right hand. It can create agents and delegate to them. One per account. |
| **Agent type** | `assistant` (the main assistant only), `normal` (a profile and a prompt, chat only) or `technical` (a developer that opens sessions in folders). |
| **Turn** | One run of an agent's CLI on its node, from an input (operator message, report, schedule) to its final answer. |
| **Session** | A tmux session on a node running an interactive CLI in one folder, started by a technical agent to do a piece of work. |
| **Brief** | The first prompt a session receives: the task, its context and how to report. |
| **Task** | A request travelling down the chain (operator → assistant → agent → session) with its origin channel. Every task ends in a report that travels back up the same chain. |
| **Report** | What a session or agent sends up the chain when a task finishes, blocks or needs a decision. |
| **Channel** | Where a request came from and where its answer must go: an agent's chat in the web first; Telegram or WhatsApp later. |
| **Tool category** | The set of devpit MCP tools a process sees, by role: `assistant`, `technical`, `normal`, `session`. |
| **devpit Agents MCP** | The MCP server the node serves on localhost to the agents and sessions it starts, exposing the tools of their category. Mandatory in every process. |
| **Memory** | What agents remember, kept by the cloud: the node forwards the `memory_*` tools with what it knows of the caller, and keeps none of its own. |
| **Memory scope** | Where a memory belongs: `operator`, `agent`, `company`, `project` (a folder) or `task`. |
| **Project** | A codebase the operator works on, in a folder on a node; learned once into a profile and project memories. |
| **Company** | A group of projects (the operator's employer or a client), with its own memories shared by its projects. |
| **MCP profile** | A set of extra MCP servers attached to the account, an agent type, an agent or a session template. |
| **Feature** | An optional capability switched on per account, agent or project, such as devflow. |
| **Specialist** | A ready-made agent devpit makes, signs and maintains, that runs on the operator's computer (ADR-0012). The node runs only what devpit signed and the operator approved. |

## Avoid

- "runner", "brain", "hub" for node and cloud.
- "worker" or "bot" for agent or session.
- "pc", "machine" or "host" for node in code and UI.
