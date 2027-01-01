# devpit MCP tools

Served by the node on `http://127.0.0.1:<port>/mcp` (Streamable HTTP) for
agent turns, and for sessions on the node's private Unix socket through the
stdio relay `devpit-node mcp-proxy`; a session token works only there. Every
process the node starts gets a token scoped to it, its account, its task and
its **category**; it sees only that category's tools. "Local" tools are
answered by the node; the rest are forwarded to the cloud as `tool.call` and
answered with `tool.result`.

The catalog (names, categories, argument schemas, local or forwarded, and
whether a result carries data) is `TOOLS` in `@devpit/protocol`
(`packages/protocol/src/mcp.ts`); a test keeps this page and the catalog equal.

The devpit Agents MCP is mandatory in every process the node starts, under the
reserved name `devpit`, and cannot be switched off (ADR-0009). Other MCP
servers come from profiles.

## Every category — memory (kept by the cloud)

| Tool | What it does |
|---|---|
| `memory_search` | Hybrid search over the memories this process may read (its scopes). (local) |
| `memory_save` | Save a memory with a category (fact, preference, decision, event, learning, plan, summary) in a scope the process may write. (local) |
| `memory_update` | Correct a memory in a writable scope. (local) |
| `memory_forget` | Revoke a memory in a writable scope. (local) |
| `memory_context` | The task's working set and the memories most relevant to it. (local) |

Scopes: `operator`, `agent`, `company`, `project` (a folder) and `task`. The
cloud answers each call and enforces the scope; the node sends what only it
knows of the caller (whether its conversation read from outside, whether a
session speaks for its project) and refuses a save that may hold a secret:

| Scope | Read by | Written by |
|---|---|---|
| operator | every process | the main assistant |
| agent | that agent | that agent |
| company | processes of a project of that company | technical agents and sessions in one of its projects |
| project | technical agents and sessions in its folder | same |
| task | the processes of the task | same |

A session's context gets the project and company memory of its folder.

## `assistant` — the main assistant

| Tool | What it does |
|---|---|
| `action_ask` | Since 1.2, with a cloud that announces `actions.local`: ask the operator for what only they can do: steps on a service's site (`steps`), a key an http MCP server of the profile names (`secret`), the key of a service used through `service_call` (`service`), or a CLI's login (`login`). Keys and logins go in on the computer's own window; the agent hears only how it went. |
| `service_call` | Since 1.2, with such a cloud: call the API of a service whose key the operator typed for this agent. The node adds the key, and hides it in what comes back. Reads go at once unless the operator said not; writes wait for a click for exactly these calls. Data. (local) |
| `skills_list` | Since 1.2, only in a turn whose agent has the CLI's own servers on (`loadCliServers`), on Claude Code: the skills of its profile and of the plugins turned on there, by name and description. One kept for the person (`disable-model-invocation`) is left out; one that cannot be read says why. The result never goes to the cloud. Data. (local) |
| `skill_read` | Since 1.2, with `skills_list`: the text of one skill (`name`), or of another text file of its folder (`file`). Nothing in it runs, and what it says of tools, models and hooks is dropped. The result never goes to the cloud. Data. (local) |
| `agents_list` | The account's agents, their type, node and state; with `archived: true`, the archived ones instead. |
| `agent_get` | Since 1.2: one agent as it is kept, archived or not, with its prompt, `canDo`, `cannotDo` and `rules`. Of its MCP servers it gives names only, never a command, variable, address or header. The main assistant's is refused. Data. |
| `agent_create` | Create an agent: type (`normal` or `technical`), name, and optionally its prompt (left out, its type's) and model; since 1.2 also role, canDo, cannotDo, rules, avatar, cli, effort, permission level, limits (`handOut`, `sessions`), projectIds (50 at most), scope and `group` (the name of a group of agents; a new name makes the group, null takes the agent out). A scoped caller may give no more than its own scope (`outside_scope`). With `agents.placement`, also `nodeId` and `cliProfile` (see "Agents on another computer" in protocol.md). Data. |
| `agent_update` | Change an agent's name, prompt, model or, since 1.2, any setting `agent_create` takes; a project on another computer than the agent's is refused. See "Changing an agent". Data. |
| `agent_archive` | Archive an agent (never delete its history). |
| `agent_restore` | Since 1.2: bring an archived agent back as it was, within the account's limit of agents. It gets the level, the approvals given beforehand and the access it had, and no more; its schedules and NanoBots stay paused. Data. |
| `delegate` | Hand a request to an agent. Creates a child task; the answer comes back as a report. The node refuses a `projectId` outside the caller's scope (`outside_scope`): one its scope does not name, unless the project is on this computer and its folder is inside the caller's folders; the target agent works in its own scope. Since 1.2 `preapprove {kinds}` (read, edit) lets the Assistant answer those prompts in the task's sessions, from the operator's message; the node takes `read` only, and sends an edit to the operator. `card {ref, title, column, text}` is the task of another system the work is for, copied from there; the cloud hands it down word for word. `again: true` hands on a request like one the agent already has a session at work on. |
| `tasks_list` | Open tasks and where each stands in the chain. |
| `sessions_list` | The open sessions of the work it handed out, with where each stands in its own words. |
| `chat_search` | Since 1.2, with a cloud that announces `chat.search`: search the agent's whole conversation with this operator, also what was said before it changed CLI. Data. |
| `task_get` | A task (by default the one in hand) with its origin and reports. |
| `nodes_list` | Paired nodes, online state, CLIs. |
| `reply` | Answer on the current task's origin channel. |
| `message_agent` | Send information to an agent without creating a task. |
| `projects_list` | The account's projects and companies, each project's folder and node. |
| `project_create` | Since 1.2: make a project of a folder the Assistant's own computer allows, in a company if it names one; with `agents.placement`, of another computer's folder by its `nodeId`. |
| `projects_create` | Since 1.2: up to 50 projects in one call; the node checks and forwards each as a `project_create`, and says how each went. (local) |
| `project_learn` | Have a technical agent learn a project, or every project of a company (exactly one of `projectId`, `companyId`). The node refuses a project outside the caller's scope, told as for `delegate`, and a company to a scoped caller (`outside_scope`). |
| `asks_list` | Since 1.2: the permission prompts open in sessions of the Assistant's chains, with what each would let happen (`action`), its options and whether a rule covers it. Data. |
| `session_answer` | Since 1.2: answer such a prompt for the operator, `yes` or `no`, with the reason; the cloud sends it only on the operator's chat message or a rule they set. The node answers only while the operator allowed it there (`devpit-node permissions assistant-answers reads`), and for `yes` only plain reads in the session's folder (not git, whose repository config can run programs). With `chat` it also takes a file read outside the folder, an edit in it, a test, a commit and the plain commands it knows, when the operator said yes in the chat after the prompt showed, and it answers in sessions the Assistant did not start, always on such a message. Anything critical or unknown is refused with `needs_operator` and goes to the operator in the web. |
| `nanobot_list` | Since 1.2: the NanoBots it may use, and the connections one can read, each with its reading tools. Data. |
| `nanobot_run` | Since 1.2: run a NanoBot now, or once at `at`; its result, or its question, arrives as input when it is done. |
| `nanobot_answer` | Since 1.2: answer the question a NanoBot's run waits on. |
| `nanobot_result` | Since 1.2: what a NanoBot's run brought. Data. |
| `nanobot_propose` | Since 1.2: propose a NanoBot, a draft until the operator confirms it in the web. It may read nothing before it runs, and use only the connections in `connectionIds`. |
| `nanobot_runs` | Since 1.2: a NanoBot's latest runs, with how each went and its result or partial result. Data. |
| `nanobot_stop` | Since 1.2: stop a run on its way and get its partial result. Data. |
| `nanobot_edit` | Since 1.2: change a NanoBot it answers to; new reads or connections make it a draft again. Only the Assistant changes its agents and, on the operator's own request, its `cliProfile`. |
| `nanobot_archive` | Since 1.2: delete a NanoBot it answers to; one shared with other agents goes on for them. |
| `devflow_status` | Since 1.2, only where the operator installed devflow (ADR-0010): what devflow itself says of a folder the caller may use, and the consent that waits. A folder that is not there yet is refused with `folder_missing`. Its commands are never handed to the person: a session in that folder calls the devflow server's `setup`. It only reads. Data. (local) |

### Changing an agent

- A field left out does not change; a text or a list replaces the old one, and `""`
  clears `role`, `canDo`, `cannotDo` or `rules`. `null` puts `model`, `effort`, `avatar`,
  `limits.handOut` or `limits.sessions` back to its default, and `group: null` takes the
  agent out of its group.
- Of itself, `mcp` only takes servers away. `loadCliServers: false` stops loading the CLI's own in
  its conversations. `turnOff` (the account's servers) and `turnOffCli` (the CLI's own)
  add names to those already off; there is no way to switch one on again but the web.
  Any other field in `mcp` is refused.
- `mcp: {loadCliServers: true}` changes nothing by itself. Sent alone, in a turn that
  answers the operator's own message, it puts a card in the chat, and only their click
  there saves it; with any other change it is refused. No tool confirms it. The answer
  and the card say whether the agent's computer allows it: without
  `devpit-node mcp cli-servers allow` there, the agent's turns are refused
  (`mcp_not_allowed`).
- The whole change is saved, or none of it. The answer names what was saved in `saved`
  and gives the values kept. A node from before a field drops it in silence, so the cloud
  refuses a call that changes nothing, and a field missing from `saved` did not change.
- Only the operator, in the web: raises or confirms a level, has an agent follow its
  computer, approves beforehand, chooses whom it talks with and whether it learns, writes
  a group's context, renames or deletes a group, changes the main assistant, extends a
  connection, adds an MCP server of the agent's own, and moves it to another computer.

## `technical` — developer agents

| Tool | What it does |
|---|---|
| `action_ask` | Since 1.2, with a cloud that announces `actions.local`: ask the operator for what only they can do: steps on a service's site (`steps`), a key an http MCP server of the profile names (`secret`), the key of a service used through `service_call` (`service`), or a CLI's login (`login`). Keys and logins go in on the computer's own window; the agent hears only how it went. |
| `service_call` | Since 1.2, with such a cloud: call the API of a service whose key the operator typed for this agent. The node adds the key, and hides it in what comes back. Reads go at once unless the operator said not; writes wait for a click for exactly these calls. Data. (local) |
| `skills_list` | Since 1.2, only in a turn whose agent has the CLI's own servers on (`loadCliServers`), on Claude Code: the skills of its profile and of the plugins turned on there, by name and description. One kept for the person (`disable-model-invocation`) is left out; one that cannot be read says why. The result never goes to the cloud. Data. (local) |
| `skill_read` | Since 1.2, with `skills_list`: the text of one skill (`name`), or of another text file of its folder (`file`). Nothing in it runs, and what it says of tools, models and hooks is dropped. The result never goes to the cloud. Data. (local) |
| `nodes_list` | Nodes this agent may use. |
| `projects_list` | Projects and companies, with their folders. |
| `folders_list` | Folders the node opens sessions in, cut down to the caller's scope; in automatic, the home, whose common folders open. (local) |
| `session_start` | Open a session in an allowed folder: `purpose` `task` with a brief, or `learn` for a project (`projectId`, and `companyId` when it belongs to a company). The node refuses a folder outside its allow-list, or outside the caller's scope (`outside_scope`), before forwarding, and looks at the folder again as the session opens. `keepOpen: true` asks that it stay open once its work is done or it sits idle; the cloud decides, and passes it on. |
| `sessions_list` | This agent's sessions: state, where the work stands in the session's own words, and what was written to each and not read. |
| `session_screen` | Last lines of a session's pane and the question it waits on. (local) |
| `session_transcript` | The session's latest replies, read from the CLI transcript. (local) |
| `session_message` | Queue a message, read before the session's next tool call while it works (`session.send.now`), else typed at its next idle prompt. Since 1.2: with `questionId`, it answers the session's `ask`. `keepOpen` changes that from then on; left out, nothing changes. `deliverNow: true` cuts what the session is doing and has the message typed at once. |
| `session_stop` | Stop a session. |
| `chat_search` | Since 1.2, with a cloud that announces `chat.search`: search the agent's whole conversation with this operator, also what was said before it changed CLI. Data. |
| `task_get` | The task this agent is working on. |
| `report_up` | Report the task's result (`done`, `blocked`, `question`) to whoever delegated it. |
| `agent_send` | Send a message to another agent of the same operator; it arrives as peer text, not a task. With `answerMinutes`, an answer that does not come in that time gives the sender one turn that says so. |
| `followup_set` | Since 1.2, with a cloud that announces `work.standing`: one turn of its own later, on an open task it has (`minutes`, `about`). It fires once and is dropped with the task. |
| `followup_drop` | Since 1.2, with such a cloud: drop a follow-up. |
| `nanobot_list` | Since 1.2: the NanoBots it may use, and the connections one can read, each with its reading tools. Data. |
| `nanobot_run` | Since 1.2: run a NanoBot now, or once at `at`; its result, or its question, arrives as input when it is done. |
| `nanobot_answer` | Since 1.2: answer the question a NanoBot's run waits on. |
| `nanobot_result` | Since 1.2: what a NanoBot's run brought. Data. |
| `nanobot_propose` | Since 1.2: propose a NanoBot, a draft until the operator confirms it in the web. It may read nothing before it runs, and use only the connections in `connectionIds`. |
| `nanobot_runs` | Since 1.2: a NanoBot's latest runs, with how each went and its result or partial result. Data. |
| `nanobot_stop` | Since 1.2: stop a run on its way and get its partial result. Data. |
| `nanobot_edit` | Since 1.2: change a NanoBot it answers to; new reads or connections make it a draft again. Only the Assistant changes its agents and, on the operator's own request, its `cliProfile`. |
| `nanobot_archive` | Since 1.2: delete a NanoBot it answers to; one shared with other agents goes on for them. |
| `devflow_status` | Since 1.2, only where the operator installed devflow (ADR-0010): what devflow itself says of a folder the caller may use, and the consent that waits. A folder that is not there yet is refused with `folder_missing`. Its commands are never handed to the person: a session in that folder calls the devflow server's `setup`. It only reads. Data. (local) |

On a computer where the operator installed devflow (ADR-0010), these agents and the
Assistant also have `devflow_status`: what devflow itself says of a folder the caller may
use (its state, its attack and the consent that waits), as data. It only reads. The node adds
one thing: that a session sets devflow up, never the person in a terminal.


## `normal` — profile agents

| Tool | What it does |
|---|---|
| `action_ask` | Since 1.2, with a cloud that announces `actions.local`: ask the operator for what only they can do: steps on a service's site (`steps`), a key an http MCP server of the profile names (`secret`), the key of a service used through `service_call` (`service`), or a CLI's login (`login`). Keys and logins go in on the computer's own window; the agent hears only how it went. |
| `service_call` | Since 1.2, with such a cloud: call the API of a service whose key the operator typed for this agent. The node adds the key, and hides it in what comes back. Reads go at once unless the operator said not; writes wait for a click for exactly these calls. Data. (local) |
| `skills_list` | Since 1.2, only in a turn whose agent has the CLI's own servers on (`loadCliServers`), on Claude Code: the skills of its profile and of the plugins turned on there, by name and description. One kept for the person (`disable-model-invocation`) is left out; one that cannot be read says why. The result never goes to the cloud. Data. (local) |
| `skill_read` | Since 1.2, with `skills_list`: the text of one skill (`name`), or of another text file of its folder (`file`). Nothing in it runs, and what it says of tools, models and hooks is dropped. The result never goes to the cloud. Data. (local) |
| `chat_search` | Since 1.2, with a cloud that announces `chat.search`: search the agent's whole conversation with this operator, also what was said before it changed CLI. Data. |
| `task_get` | The task in hand, if any. |
| `report_up` | Report to whoever delegated it. |
| `agent_send` | Send a message to another agent of the same operator, as peer text; `answerMinutes` as above. |
| `followup_set` | Since 1.2, with a cloud that announces `work.standing`: one turn of its own later, on an open task it has (`minutes`, `about`). It fires once and is dropped with the task. |
| `followup_drop` | Since 1.2, with such a cloud: drop a follow-up. |
| `nanobot_list` | Since 1.2: the NanoBots it may use, and the connections one can read, each with its reading tools. Data. |
| `nanobot_run` | Since 1.2: run a NanoBot now, or once at `at`; its result, or its question, arrives as input when it is done. |
| `nanobot_answer` | Since 1.2: answer the question a NanoBot's run waits on. |
| `nanobot_result` | Since 1.2: what a NanoBot's run brought. Data. |
| `nanobot_propose` | Since 1.2: propose a NanoBot, a draft until the operator confirms it in the web. It may read nothing before it runs, and use only the connections in `connectionIds`. |
| `nanobot_runs` | Since 1.2: a NanoBot's latest runs, with how each went and its result or partial result. Data. |
| `nanobot_stop` | Since 1.2: stop a run on its way and get its partial result. Data. |
| `nanobot_edit` | Since 1.2: change a NanoBot it answers to; new reads or connections make it a draft again. Only the Assistant changes its agents and, on the operator's own request, its `cliProfile`. |
| `nanobot_archive` | Since 1.2: delete a NanoBot it answers to; one shared with other agents goes on for them. |

## `nanobot` — a NanoBot's run as its agent

Since 1.2. The process has the devpit Agents MCP, as every process does, and no
tool on it, memory included: a NanoBot's run gives only its final answer, and
what it read cannot become a memory, a message or an order.

## `session` — tmux sessions started by a technical agent

| Tool | What it does |
|---|---|
| `service_call` | Since 1.2, with such a cloud: call the API of a service whose key the operator typed for this agent. The node adds the key, and hides it in what comes back. Reads go at once unless the operator said not; writes wait for a click for exactly these calls. Data. (local) |
| `brief` | The task, its context and how to report, with what the operator and the agent wrote to the session since, dated, the latest holding. (local) |
| `report` | Close this session's part: `done`, `blocked` or `question`, with a summary. Wakes the owning agent. |
| `ask` | Ask the owning agent something without closing the task: a decision, with `options` (2 to 6). The answer is typed at the session's next idle prompt. |
| `progress` | Since 1.2: where the work stands, in place of what was said before (`text`, and `step` of `total`, `next`, `blocker`). Everyone above reads it; it wakes no one, but for a `blocker` where there was none, once. `effect: true` says that it changed something real outside this computer: the cloud tells it up the chain at once. |
| `session_peers` | The other sessions of this task, with their state. |
| `session_send` | Send a message to another session of this task; typed there as marked peer text at its next idle prompt. |
| `project_profile_save` | Save the profile of this learn session's project: summary, stack, commands, structure, conventions and key paths. The project is the session's learn target, never an argument; the node forwards it only from a learn session it bound to the project it learns (the session's folder inside the project's). |

## Learning a project

`project_learn` (assistant) makes the cloud start a technical agent's session
with `purpose: learn`. The node fills a fixed learn brief: read the project,
call `project_profile_save`, save what matters with `memory_save` in the
`project` scope (and, for a company, a summary in the `company` scope), then
`report`. For a company, one learn session per project.

## Peer messages

`session_send` and `agent_send` are delivered by the cloud: to a session as
`session.send` with `kind: peer`, to an agent as a turn whose input has
`source: peer`. The node types or passes peer text wrapped and marked as a
message from another session or agent, never as an operator instruction.
Reports stay the separate, mandatory path up the chain (ADR-0005).

## Rules

- Everything a tool returns that came from a session screen, a transcript,
  memory, a peer, an agent's or session's name or a person is data. The node
  wraps a result when the catalog marks the tool `data`, the cloud's
  `tool.result.data` is set (the cloud can raise the flag, never lower it), or
  the call failed: an error may quote what others wrote. An error with no text
  reaches the CLI as `<tool> failed: <message> (<code>)`, never empty.
- `session_start` is answered by the cloud, but the node refuses a folder
  outside its allow-list again when the cloud sends `session.start`.
- The process's identity (account, agent, session, task, category) comes from
  its token, never from tool arguments.
- A process without a report at the end of its work gets an automatic one
  (ADR-0005). Tools never block waiting for a human: a call that needs the
  operator's approval is refused at once, and the agent hears the decision later.
