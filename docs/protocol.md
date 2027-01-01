# @devpit/protocol v1

The contract between a node and devpit Agents. Lives in `packages/protocol`
(Zod schemas plus inferred types). The cloud imports the same package, so a
change breaks both builds together.

## Transport

- The node opens a WebSocket to `<cloud>/node` (relay mode) and keeps it:
  heartbeat, reconnect with backoff, a send queue while offline. The cloud URL
  is configurable (`--cloud`, `DEVPIT_NODE_CLOUD`, config). Pairing needs it
  named: with none, `devpit-node pair` refuses and prints the command for the
  local dev server `ws://127.0.0.1:8787/node`, because any account on the
  computer could listen on that port first. Production is
  `wss://agents.devpit.app/node`. Plain `ws://`/`http://` is accepted only for
  loopback hosts. The node then talks only to the cloud it was paired with.
- The node token travels in the upgrade request's `Authorization: Bearer`
  header, never inside a message.
- JSON messages: `{ v: 1, type, id?, re?, ...payload }`. `id` on requests,
  `re` on their answers. `v` is the protocol's major version. A message is at
  most 1 MiB; anything larger, malformed or of an unknown type is dropped by
  the receiver (`decodeCloudToNode` / `decodeNodeToCloud` never throw).
- `hello` carries `protocol` (`major.minor`); the cloud answers
  `refused: outdated` when the node is too old, and stays compatible with the
  previous minor version (`isCompatible`).
- A path is absolute, with `/` between its names and none at its end:
  `/home/ana/work`, or on Windows `C:/Users/ana/work`, with the drive's letter
  in upper case. `\`, `.` and `..` segments, a name with a `:` or that ends in a
  dot or a space, `//server/share`, `//?/` and the drive alone are refused
  (`absolutePath`). So one rule compares them: a folder holds what begins with it
  and a `/`. A node on Windows sends its paths this way and takes no other.

## Messages (v1)

Schemas in `packages/protocol/src/{handshake,messages}.ts`; every type has a
contract fixture. Text that came from a screen, a transcript, a peer or a
person is data for the receiver, never an instruction.

Cloud → node

| Type | Purpose |
|---|---|
| `welcome` / `refused` | Accept the node (`nodeId`, `accountId`, `heartbeatSec`, and since 1.2 `approvalKeys` and `capabilities`: what the cloud understands beyond 1.1, today `queue`, `memory.cloud`, `specialists`, `chat.search` and `actions.local`; and `address`, the public IP address it sees the node at, when it knows it: the node opens no page there for a NanoBot) or refuse it (`invalid_token`, `revoked`, `outdated`, `replaced`) and close. |
| `ping` | Keepalive; the node answers `pong` with `re`. |
| `turn.start` / `turn.cancel` | Run or stop an agent turn: agent profile, input (`operator`, `report`, `peer`, `schedule`, and since 1.2 `nanobot`), project (with its learned `projectProfile`, when it has one) and company, resolved MCP profile. Since 1.2 the `workspace` (one per account for now, its id the account's) and the agent's `scope`: `free` (anywhere in the allow-list) or `folders` (only inside those folders, with the projects they hold; an empty list means nowhere on this node); none means free. Also `limits.stalledMinutes` (5 to 120, null for never, 10 when absent): a turn whose CLI says nothing for that long, with no tool of its own running, is ended with the error `stalled`. `priority` (since 1.2: `operator`, `agent`, `schedule`, `background`) may lower the class the node reads from the input, never raise it. A turn that does not fit waits (see "A full node"), or is refused with `limit`. Since 1.2 `memory`, to a node that announces `memory.cloud`: what the turn starts with (see Memory), and `carried`, to a node that announces `engine.codex` or `engine.opencode`: what was said before the agent changed CLI (see Engines). |
| `turn.withdraw` | Since 1.2, only to a node that announces `turn.withdraw`: take back a turn that still waits to start, and no other. See Engines. |
| `tool.result` | Answer to a forwarded `tool.call` (`re`), with `data` when it carries outside text. Since 1.2 the answer to an `ask` names its `questionId`. The agent's answer comes as a `session.send`, typed at the session's next idle prompt. |
| `repo.query` | Since 1.2, only to a node that announces `repo`: the state of the repository a folder is in, for its project's page. |
| `memory.review` | Since 1.2, only to a node that announces `memory.review`: look at finished work (`said`, each with a `ref`) for up to `most` things worth remembering, with a small `model` and nothing else. See Memory. |
| `memory.summarize` | Since 1.2, only to a node that announces `memory.summarize`: sum up what was said in a conversation (`said`, the summary so far in `previous`), with a small `model` and nothing else. See Memory. |
| `nanobot.start` / `nanobot.cancel` | Since 1.2, only to a node that announces `nanobots`: reason over what the cloud collected for a NanoBot (`instruction`, `fields`, `items`, `answers`, `model`), or stop. See NanoBots. |
| `specialist.install` / `specialist.withdraw` | Since 1.2, only to a node that announces `specialists`: install a package devpit signed, with the operator's click, or take a newer list of withdrawn versions. See Specialists. |
| `specialist.check` | Since 1.2, same nodes: what would keep a Specialist from running on a folder. Runs nothing. |
| `specialist.start` / `specialist.cancel` | Since 1.2, same nodes: one run the operator clicked for, or stop it. |
| `person.left` | Since 1.2, to a node that announces `people.apart`: the person `personId` is no longer of the team. Their turns and sessions end and the node deletes their folder. It may come more than once (see "People of a team"). |
| `agents.removed` | Since 1.2, to a node that announces `agents.cleanup`: of the agents an `agents.kept` named (`queryId`), those the cloud deleted for good, of this node's account. An archived agent, or one the cloud does not know, is never among them. See "What a computer keeps". |
| `file.query` | Since 1.2, to a node that announces `files.read`: a file an agent read or wrote (`queryId`, `agentId`, `path`), to show in the chat. See "Files and pictures in the chat". |
| `turn.file` | Since 1.2, to a node that announces `input.files`, before the `turn.start` that names it: one part of a document of the turn's input (`turnId`, `fileId`, `part` from 0, base64 `data`). |
| `turn.image` | Since 1.2, to a node that announces `input.images`, before the `turn.start` that names it: one picture of the turn's input (`turnId`, `imageId`, `mediaType`, base64 `data`). |
| `action.ask` | Since 1.2, to a node that announces `actions.local`: something only the person can do on this computer (`actionId`, `agent`, `title`, `why`, `wanted`, `expiresAt`). Sent again after each `welcome` while it waits. See "What only the person can do". |
| `action.drop` | Since 1.2, to such a node: the action ended; with `key`, the key kept for it ends too (`task`, its work is over; `all`, its agent is gone). |
| `folders.query` | Since 1.2, to a node that announces `folders.suggest`: which project folders its operator already uses in the CLIs (`queryId`). See "Suggested folders". |
| `session.start` / `session.stop` | Open a tmux session (`purpose` `task` with a brief, or `learn` with a learn target naming its project, and its company for a company) or stop it. It may carry the project's learned `projectProfile` (since 1.1) and the agent's `permission` level (since 1.2): `ask`, `default`, `auto` or `full` (`read-only`, of older clouds, is taken as `ask`), run as the CLI's `manual`, `acceptEdits`, `auto` or `bypassPermissions`; without it, the node's default. A level above the node's ceiling is refused with `permission_mode_refused`, one the installed CLI does not offer with `permission_mode_unsupported`; neither is ever lowered. Since 1.2 also `chain: assistant` for a session of a chain the Assistant started (only such a session takes an agent's answer to a permission prompt), the `workspace` and the agent's `scope` (a learn session's is its target's folder); a folder outside the scope is refused with `outside_scope`. With `resume` a session closed before opens again under its id, with its CLI conversation (`--resume`) and in its folder; its brief is not typed, and `conversation_missing` answers when the node no longer has the conversation. `limits.idleMinutes` (5 to 1440, null for never, 30 when absent) is how long it may sit idle before the node closes it. `priority` (since 1.2, `agent` when absent) orders it when the node is full. `memory` (since 1.2, to a node that announces `memory.cloud`) is what it starts with (see Memory). `session.stop` may carry a `reason`: with `done` or `idle` the node stops it only when it sits idle at its prompt with nothing open, queued, running in the background or just typed, and otherwise sends its `session.state` again; with `operator`, or none, it always stops. Since 1.2, to a node that announces `session.keep_open`, `keepOpen: true` gives it a longer idle limit: 4 hours, or `limits.idleMinutes` when longer (null is still never); `session.stop`, the operator and the limit on sessions still hold. `readOnly` and `readFolders` are taken and ignored: see Read-only sessions. |
| `session.send` | Text typed at the session's next idle prompt; `kind: peer` is typed marked as peer text. Typed text (and a session's brief) has no control character but newline and tab: no CR, no ESC. Blank text is refused (`empty_text`). Since 1.2, to a node that announces `session.send.once`, its `id` is typed once: the node writes it down, then answers `session.state` with `re`, also when the text waits its turn, and answers the same again when the id comes again. An `error` with `re` says it was not typed, and the id may be sent again; a session that ends with a text it took and did not type says so (`session_ended`) before its `session.ended`. So does one whose text went in while somebody typed there (`typed_over`), as the node then presses no Enter: sent again at the next prompt, it is typed only if the conversation has not had it since, and only confirmed otherwise. Its `keepOpen`, when there, is the session's from then on: `false` undoes one from `session.start`, and `keepOpenUntil` goes with it. One sent again with the same `id` changes nothing. Since 1.2, to a node that announces `session.send.now`, one with `now: true` for a session at work waits for its next tool call instead of its next prompt: that call does not run, and its answer is the text. Only then does the node answer with `re`. A turn that ends first has it typed at the prompt, as any other. A subagent's calls are not held back. |
| `session.deliver` | Since 1.2, only to a node that announces it: cut what the session is doing, as an Esc of its person's would, so that the messages it holds are typed now. `by` is the operator, or the agent the session belongs to. Refused with `error`, and nothing cut: `nothing_held`, `not_busy` (at its prompt, or a prompt waits for its answer), `unknown_session`. |
| `session.answer` | Since 1.2: the operator's answer (`yes`, `yes_auto`, `no`) to the permission prompt `askId` the session waits on, taken whatever the web-typing setting. The node re-reads the screen, moves the CLI's own selection to that option and presses Enter; it never types text. Refused with `error`: `ask_closed` (no such prompt open any more, or its id is stale), `choice_not_offered`, `above_ceiling` (`yes_auto` switches to a mode past the node's ceiling), `not_operator` (`by` is not the operator, or an agent's answer lacks `onBehalfOf` or `basis`), `needs_operator` (since 1.2: an agent's answer the node does not take; the cloud asks the operator in the web). The node logs who answered and what. Since 1.2 an agent may answer for the operator (`by.kind: agent`, `onBehalfOf` the operator, `basis {kind: chat\|rule, ref}`), and the node takes it only when `devpit-node permissions assistant-answers reads` (or `chat`) was run there, the session carries `chain: assistant` (or, with `chat` alone, any session: then every answer, a `no` or a plain read included, needs the `chat` basis described below), the choice is `yes` or `no` (never `yes_auto`), and for `yes` the prompt is a plain read in the folder, or one of the calls in ADR-0003's amendment of 2026-12-19 while the operator set `assistant-answers chat` there. For those the basis is `chat` and carries, in ms before this is sent, `agoMs` (when the operator wrote that message) and `askAgoMs` (when the cloud was first told of this prompt). The message must be the newer one, and newer than the prompt by the node's own clock too; without both, or with an older message, it answers `needs_operator`. The node reads `action` from Claude Code's PermissionRequest hook, the exact call, bound to the dialog only when the screen shows that same command or file; otherwise the prompt is `other`. |
| `session.form` | Since 1.2: the operator's answer (`accept`, `without`, `decline`) to the form `formId` the session waits on (`form` in `session.state`): what an MCP server asks its person through the CLI (elicitation). `accept` sets the form's only field to yes, `without` sets it to no and accepts too. The node presses one key at a time and reads the screen after each: Enter goes out only on that same form, with the right button selected. It never types text; a form with any other field has no `options` and is answered in the terminal. Refused with `error`: `not_operator` (no agent and no rule answers one), `form_closed` (none open, or a stale id), `form_unread` (the screen did not show what the node expected, so nothing was answered; the form comes again with a new `id`), `form_unsure` (it did not close at the node's key, so it may still take it; it comes again with no `options`), `choice_not_offered`. |
| `approval.answer` | Since 1.2: the node's `approval.request` `requestId` has no approval yet: `asked` (the operator has the card) or `refused`, with a `message` the agent gets as it is. |
| `approval.grant` | Since 1.2: an approval the cloud signed from the operator's click. See Connections. |
| `terminal.open` / `terminal.input` / `terminal.resize` / `terminal.close` | Live pane stream for the web; input is raw bytes as base64. The node handles them in arrival order. One stream per session: opening one closes the session's other stream (`closed`). Input is refused (`terminal_input_off`) until the operator runs `devpit-node terminal input allow` on the node, and past a backlog (`input_backlog`); `not_typed` says the session's terminal did not take it; an open past the backlog gets `busy`. A resize never waits behind the keys: only the last size asked counts, the node checks that the pane took it, and then sends the screen again. Since 1.2, to a node that announces `terminal.history`, `terminal.open` may ask for up to 5000 lines of scrollback (`history`; 200 without it). Since 1.2 `terminal.input` may say who typed (`by`); only the operator types in a live terminal, and input from any other sender is refused (`not_operator`). Sessions the node launches show no suggested prompt (`CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`), so an Enter at an empty prompt sends nothing. A stream ends with `error` when the node goes offline. |

Node → cloud

| Type | Purpose |
|---|---|
| `hello` | Protocol, node version, OS, architecture, capabilities (the token is in the upgrade header). Since 1.2 a node announces what it does beyond 1.1, and the cloud asks only an announcing node for it: `session.resume` (it opens a closed session again), `session.idle_close` (it keeps the idle and stalled clocks itself, so the cloud does not), `session.keep_open` (it takes `keepOpen`), `session.keep_until` (it takes `keepOpenUntil`), `session.deliver` (above), `connections` (below), `cli_servers` (it leaves out the CLI's own servers a profile names), `cli_profiles` (it takes `cliProfiles`; see CLI profiles), `nanobots` (below), `repo` (it answers `repo.query`) `session.send.once` (it types each message once and confirms it: `session.send`, above), `session.send.now` (it takes `now`) and `turn.once` (it runs no turn twice: `already_ran`, below; not said while its record of turns could not be read whole, so it is read from each `hello`), `memory.cloud`, `memory.summarize` and `memory.review` (see Memory), `specialists` (see Specialists), `turn.withdraw` (it takes back a turn that waits; see Engines), `folders.suggest` (it answers `folders.query`; see Suggested folders), `worktrees` (it takes `session.start.worktreeOf`: the folder is a git worktree of the repository in that one, and has its place in the agent's scope; it looks at git's own files both ways and refuses with `not_a_worktree` when they do not agree. The allow-list holds as ever. Who can already write both in that folder and in the repository's `.git` can make the two agree, so this tells worktrees apart and is no wall between folders on the allow-list). |
| `pong` | Keepalive answer. |
| `settings.state` | The node's settings and their version (on connect and on change), allow-list read-only; since 1.2 `allowList.mode` says whether sessions open in its `folders` alone (`list`, and when it is not sent) or in the common folders inside them too (`auto`: the node refuses the home itself, hidden folders and the system's with `folder_not_allowed`), and `allowList.free`, with `auto`, that any folder of the computer opens but the home itself, the node's own and those known to keep keys or logins; since 1.2 `terminalInput` says whether the web may type into live terminals, `permissions` the default and ceiling levels, `assistantAnswers` whether the Assistant may answer prompts and `assistantLevel` how far (`deny`, `reads`, `chat`; a node that sends only the first is at `reads` when it is true), and `cliProfiles` the CLI profiles named there (see CLI profiles), and `checks` what `devpit-node doctor` finds of git, the service, start at boot and memory, with the fix to show and copy. All of it is set on the node only. Since 1.2 `limits` are the ones that apply now, and `limits.ceiling` the most this computer takes. |
| `mcp.state` | Since 1.2: the MCP servers one of the node's CLIs has of its own (`cli`, `servers`: `name`, `transport`, `scope` `user`, `plugin` or `account`), as the CLI lists them, and whether the operator lets turns load them (`allowed`) and read the CLI's skills (`skills`: `on`, `off`, or `waiting` for their word on this computer; since 0.8.8, left out before). At most 64, names only: never a command, an address or a credential. On connect and on change; the CLI is asked every 6 hours. |
| `turn.event` / `turn.done` | Streamed events (`init`, since 1.2 with the MCP servers the CLI started with, their status and tools; `text_delta`, `text`, `tool_use`, `tool_result`, and since 1.2 `queued`, and `compacted` to a cloud that announces `memory.cloud`) and the result of a turn. turn.done may carry `restarted` (since 1.2): the conversation the cloud named could not be resumed, so the turn began a new one (its `cliSessionId`), `not_found` (gone from the node's config dir) or `config_dir_changed` (made under another config dir, never resumed there); `previous` names the old id. Since 0.3.1 the node runs no turn twice: a `turn.start` for one whose CLI was already given the message ends with the error `already_ran`, whose text says how it ended here. It is final: only `busy` and `limit` are worth sending again. One that runs now is left to run, without an answer; one that only waited runs. Since 0.8.6 a `tool_use` has its `input`, and a `tool_result` its `text`, only for a call the node itself answered; of any other tool they are empty, and so is the text of `session_screen` and `session_transcript`. |
| `repo.state` | Since 1.2: the answer, with the same `queryId`: branch, head, upstream, how many paths changed, up to 20 commits, the remote (host and path only) and up to 10 pull requests as `gh` lists them. Nothing is fetched or written. `refused: not_allowed` for a folder not on the allow-list; `git: false` for one in no repository, in one whose root is not allowed, or in one part of whose history or config is. `dirty` is counted with every content filter off, and absent for a partial clone. Data. |
| `folder.seen` | Since 1.2: a folder a session works in, once while the node runs, with its repository's root and remote when that root is allowed too; the cloud makes a project of it. Data. |
| `memory.reviewed` | Since 1.2: what a `memory.review` found (`reviewId`, `proposals`, none being an answer too), or why it did not run. Data: the cloud decides what is kept. |
| `memory.summarized` | Since 1.2: the summary a `memory.summarize` asked for (`summaryId`), or why there is none. Data. See Memory. |
| `agents.kept` | Since 1.2, to a cloud that announces `agents.cleanup`, about once a day: up to 500 agents this computer keeps a folder or a conversation of (`queryId`, `agentIds`); more go in other messages. |
| `file.state` | Since 1.2: the answer to a `file.query` (`queryId`): its `mediaType`, `bytes`, and `text` (`truncated` past 512 KiB) or base64 `data` for a picture, or `refused`. |
| `action.state` | Since 1.2: how an action stands (`waiting`, `done`, `unchecked`, `declined`, `failed`, with a `fault`). Never a value, nor what a service answered. |
| `folders.found` | Since 1.2: the answer to a `folders.query` (`queryId`): up to 100 `folders` (`path`, `sources`, `usedAt`, `allowed`), how many are `outside` the allow-list, and `partial` when a limit was reached. Paths are data. See "Suggested folders". |
| `nanobot.done` | Since 1.2: how a NanoBot's run ended (`ok`, `error`, `cancelled`), with its `outcome` (a `result` in the fields asked for, or a question to `ask`), tokens and duration. The outcome is data. |
| `specialist.state` | Since 1.2: the Specialists installed and what isolates them here, on connect and on every change. See Specialists. |
| `specialist.installed` / `specialist.checked` | Since 1.2: how a `specialist.install` ended, and what a `specialist.check` found missing, with the same `requestId`. |
| `specialist.progress` / `specialist.done` | Since 1.2: where a run is, and how it ended: how many holes were confirmed, refuted and not tested. |
| `turn.withdrawn` | Since 1.2, the answer to `turn.withdraw` (`re`), with a `status`: `withdrawn`, `started` or `unknown`. See Engines. |
| `tool.call` | A devpit MCP call to be answered by the cloud, with the calling process's identity from its token (category, agent, session, task, turn). The account is never in the message: the cloud takes it from the connection and checks every id in `process` belongs to it. Since 1.2 a `memory_*` call or a session's `report`, to a cloud that announces `memory.cloud`, carries `memory {outside, project}`, what only the node knows of the caller (see Memory). |
| `session.state` | Session `starting`, `busy`, `idle`, `waiting` (with the question), `ended`, `error`; since 1.2 with `compacted {at}`, when its conversation was last compacted (by the CLI itself, by the operator, or by the node to give it the current tools), sent at once and with every state after it: what the session was told before may be gone; and since 1.2 with the `permission` level it runs at, sent again when the level changes though the state did not, and after each `welcome` once for every open session. Since 1.2 also `interrupted {at, by, via, code}`, with `idle` and until the next turn starts, when the last turn stopped before its end: `by` is `operator` (with `via` `web` or `computer`), `agent`, `cli`, or `unknown` when the node cannot tell, and `code` is `key` (a key or a tap in its terminal), `refused` (a No to its prompt, from the web or by an agent), `usage_limit` or `api_error` (the CLI by itself: its account's limit, or its API did not answer) or `unknown` today. It carries nothing that was typed or shown. Since 1.2 also `background`, with `idle`: how many tasks and timers of its own the CLI still runs, one of which starts its next turn; absent when there is none. And `ask {id, kind: "permission", options}` while the screen shows a permission dialog the node reads: a new id per prompt; `yes_auto` only for a "switch to accept edits / auto mode" option within the ceiling, never for one that saves a standing rule. A state without `ask` means no prompt is open. Since 1.2 `screen {id, kind, since}` says it waits on a screen of the CLI's own that only a person answers (`theme`, `security_notes`, `trust_folder`, `login`, `menu`, `no_signal`, `unknown`; more may come), whose text is `question`, but for `login`, and with the account left out; never with `ask` or `form`, and its `id` stays while the same one shows. Of an MCP tool, `question` starts with a line that names the tool and says what it does, as the CLI draws them. `queued {reason, ahead}` (since 1.2) says a `starting` session waits for a place. Since 1.2 `ask.action {kind, inScope, summary}` is the node's reading of what the prompt would let happen: `read`, `test`, `edit`, `commit`, `push`, `pr`, `deploy`, `destructive`, `production`, or `other` when unsure; a command that names more than one is the worst of them. `ask.request` is the call itself, for the operator to read: `tool`, `description`, `command`, `file`, `diff` or `input`, `folder`, `branch`, `worktree`, what did not fit (`cut`), whether the screen shows only part of it (`partly`) and what made it ask (`why {level, rule}`). Its secrets are hidden on the node, but a command is whole or not there: one that may hold a secret, or is too long, has no `request`, and `ask.action.summary` says so. `ask.withheld` (`secret` or `too_long`) says why what the call would do was not sent, with no `request` or with one that lacks what its `cut` names. It is absent too when the node cannot tell which call the prompt shows. Either way the operator reads it in the session. `ask.grants` is the level `yes_auto` turns on. |
| `session.screen` | A session's screen. No node sends it since 0.3.12. |
| `session.ended` | Exit reason (`exited`, `stopped`, `lost`, and since 1.2 `idle`: the node closed it, idle past its limit) and code and the screen tail (feeds automatic reports). |
| `terminal.output` / `terminal.closed` | Pane bytes for an open terminal, in order, the first chunk a snapshot, with the modes its program set (at most 16 KiB a chunk); a gap in `seq` means some were lost: open a new stream; the stream's end (`closed`, `session_ended`, or `error` when the pane could not be piped or passed 64 MiB of output: open a new stream). |
| `approval.request` | Since 1.2: a call that writes to an outside service needs the operator's approval: whose it is, the tool, its arguments and their digest. |
| `error` | A request the node refused or failed (`re`, `code`, `message`, `subject`). |

`turn.steer` comes after the MVP.


## CLI profiles

Since 1.2, to a node that announces `cli_profiles`. A profile is a Claude Code
config dir with a login of its own, which the operator names on the node
(`devpit-node config set claude-profiles.add NAME=FOLDER`). `settings.state`
carries them in `cliProfiles`: `cli`, `name` and `loggedIn`, as the CLI's own
status command says; never the folder or the account. The one the node runs
with is `default`, is not listed, and its login is the one in `clis`.

- `turn.start` (in `agent`), `session.start` and `nanobot.start` (in `agent`)
  may carry `cliProfiles`, 1 to 8 names, the preferred first; `default` may be
  one of them. The node takes the first that is there and logged in. With none
  it answers `cli_profile_unavailable` and starts nothing: another login could be
  another account. A named one has only the login of its folder: nothing the
  node's environment or the computer's active account says stands in for it.
  Without the field the node's default runs, as before.
- A usage limit is never a reason to take another profile: that would get around
  the limit of a subscription. Work that hits one ends with its error, or waits in
  its session, on the profile it began with. The order looks only at who is logged in.
- `turn.done` and `session.state` say in `cliProfile` which one was taken, only
  when some were named.
- A conversation lives in the profile it was made under. A turn that runs with
  another begins a new one (`restarted`, `config_dir_changed`). A session opened
  again goes on with its own (`default`, when it began with none named), whatever
  `cliProfiles` says now.
- `cli_login` ends a turn, a NanoBot's run or a summary whose CLI had no login to
  answer with; `cli_outdated`, one whose CLI is logged in and did not use it, which an
  update of the node may put right. The text says what to do on the computer. Sending
  it again before that ends the same way.

## Engines (since 1.2)

An engine is how a node runs one CLI. A node with one for Codex
and an API key for it announces `engine.codex`, connecting again when a key is kept or
removed, once nothing runs; only then does the cloud send it `cli: "codex"`.
In the same way `engine.opencode` says that agents' turns, and nothing else, can run on
OpenCode (ADR-0016): `clis` never names it, and `agent.model` must, as `PROVIDER/MODEL`.

- `settings.state` says in each of `clis` whether the CLI is there (`installed`),
  whether it can be used (`loggedIn`) and, in `engine`, what the node does with it:
  `nanobots`, `sessions`, `effort` and `cliServers`. With no `engine`, Claude Code
  does all of it and any other CLI nothing. For Codex `loggedIn` means an API key of
  the person's own, kept on their computer: a ChatGPT login does not count, and
  nothing of the key leaves the node.
- `turn.start` names the CLI in `agent.cli`, `nanobot.start` in `cli`. A
  `cliSessionId` goes only to the CLI it came from. `nanobot.start` may leave `model`
  out for another CLI than Claude Code, which then uses its own default.
- A turn that waits for a place changes CLI once it was taken back. To a node that
  announces `turn.withdraw` the cloud sends `turn.withdraw`, which touches only a turn
  that still waits. `turn.withdrawn` answers it (`re`) with a `status`: `withdrawn` (it
  is gone, no `turn.done` follows, and the same `turnId` may be started again),
  `started` (too late, or cancelled before: it goes on, and its `turn.done` says how it
  ends) or `unknown` (the node has no such turn: its `turn.done` was sent, or it never
  came). To any other node it sends `turn.cancel` and waits for the `turn.done` with
  `cancelled`. A `turn.start` sent before either answer is not taken.
- The first turn after a change of CLI brings `carried`: up to 8,000 characters of
  what was said last, given as data. `outside` says whether that conversation read
  from outside; absent counts as true. The rest is found with `chat_search`.
- A turn or a run ends with `cli_unsupported` when the node has no engine for the
  CLI, `cli_missing` when it is not installed, and `cli_login` when it has no key.
  `model_unknown`: the CLI there does not know that model.
  The node never uses another CLI in its place.

## Connections (since 1.2)

The outside services an agent may use (Gmail, GitHub...) are connected on the
web. The cloud keeps the services' keys and serves their tools over MCP.

- `turn.start` and `session.start` may carry `connections`, at most 4
  (`name`, `url`, `token`), and only to a node that announces `connections`.
  The token is good for that agent and that turn or session. A `url` must be on
  the origin the node is paired with, with no query or fragment. A name is
  `composio` and then only lower-case letters and digits, which no profile
  server may take and no other server's tools can be mistaken for.
- The node keeps `url` and `token` to itself. The CLI reaches each server at the
  node, as it reaches the devpit MCP, with the process's own token; the node
  forwards the request. So neither is in the CLI's config, a log, a prompt, a
  command line or an event.
- A tool is a read only when the server's list says `readOnlyHint` and its name
  has a word of a read (`GET`, `LIST`, `FETCH`...) and none of a write (`SEND`,
  `CREATE`, `DELETE`...). Any other call needs an approval, in turns and sessions
  alike, whatever the agent's level.

A write goes like this:

1. The node looks for an approval it holds: same node, agent, server
   (`composio` when the approval names none) and tool; same
   task, session and arguments (`argsDigest`) when the approval names them; not
   expired and not used up. With one, it counts the use on disk, then forwards.
2. With none it sends `approval.request` with the arguments (an object, at most
   256 KiB as JSON; a larger call is refused on the node, and so is an eleventh
   one while ten of that turn or session wait for the operator). The cloud computes
   the digest itself and shows the operator what the arguments hold.
3. The cloud answers at once: `approval.grant` when the operator pre-approved
   that tool for that agent, else `approval.answer`. The node waits 10 seconds,
   then tells the agent that the call did not run and why.
4. After the operator's click the cloud sends `approval.grant` and tells the
   agent to call again with the same arguments. Every approval still good and
   not used up is sent again after `welcome`; the node knows those it has.

An approval is signed with Ed25519 over the UTF-8 bytes of
`canonicalJson(grant)` (keys sorted, no spaces; in `@devpit/protocol`), lives at
most an hour and is good for 1 to 5 uses. `argsDigest` is the SHA-256, in hex,
of `canonicalJson(args)`, `{}` when the call has none. `welcome.approvalKeys`
lists the cloud's public keys. The node keeps to the ones it was first given
(ADR-0003, amendment of 2026-12-12).
An empty list withdraws them all; without the field nothing changes.

The cloud's server checks every write again, and records each call (agent,
service, tool, outcome), never its content. `turn.event` carries such a call
with an empty `input` and an empty result.

## NanoBots (since 1.2)

The cloud owns a NanoBot: its schedule, what it reads, its state and what is
done with the result. The node only reasons over the items, for a cloud it
announced `nanobots` to.

- Each run is one CLI process with the order's `model` and nothing else: no
  tool but those the order brings (below), no MCP server of the operator's, none
  of their settings, no memory, an empty folder. The node stops one whose CLI says it started with more
  (`not_isolated`).
- `items` (50 at most, 256 KiB of JSON) are data. `instruction` is the
  operator's. The items of a `result` hold exactly the `fields` asked for, every
  value a text, "" when unknown. An answer of another shape is asked for once
  more, then is the error `bad_outcome`.
- What a model writes comes out as plain text: the summary (its line breaks
  kept), each field, a question and its options. None of `[ ] < > & \` is in it
  (they become `( ) ‹ › +` and a blank), nor a word that reads as an address
  (`//`, `:/`, `www.`, a site with anything after a `/`, `?`, `#` or `:`, a
  name of three labels or more), and a scheme with no blank after it gets one
  (`mailto: x`). A name of two labels stays (`Node.js`, `example.com`), and so
  does a mail address, unless what is before its `@` is a name of three labels
  or more. A text is cut to 2,000 characters (an option to 120) after that, and
  what the cut leaves is cleaned again.
- An address is only in a field named `link`: one the run was given, by its
  order's instruction, items or answers, a search, a page, or a service's answer
  (not one on a site any of the run's calls named, wherever in a word it is,
  nor at a bare IP address, as an answer may repeat a call). The node writes it as it was given, as a URL
  writes it (http or https) with `( ) [ ] ! ' *` and the backtick escaped, never
  as the model spelled it; any other is "". Show the other fields as text, and
  put `link` only in a link's target (an href).
- `ask` ends the run on the node. The cloud sends the same `runId` again with the
  same items and one more of `answers`, every one so far in each.
- The same `runId` with as many `answers` is the same work. While it runs the
  node goes on; once it ended the node sends that `nanobot.done` again, for 75
  minutes and until it restarts. So a cloud whose connection dropped, or that
  heard nothing, sends it again.
- **Attempts** (`nanobots.attempts`). `nanobot.start` may bring an `attemptId`, and the
  `nanobot.done` of that attempt brings it back. The cloud makes it: any id, never used
  twice in a run. It is not a count that may go back. Both fields are optional.
  - The same attempt sent again is the same work, whatever else in the order changed, a new
    grant too: the node goes on with it, or sends its end again, an error or `cancelled`
    too. `limit` and `disk_full` are still no end.
  - Another attempt runs anew, also after one that ended well. If one of that `runId` still
    waits or runs, the node stops it, which answers `cancelled` with its own `attemptId`, and
    starts the new one once nothing of the old one runs. The order is checked, and a
    mission's approval used, before the old one is stopped.
  - Ends are kept in memory. A node that started again since runs the same attempt again,
    except where its approval is already used up (below), and except a mission that names a
    tool that `missionToolClass` does not call a `read`, of the agent's own servers
    (`mcp.servers`) or approved by the operator: it may have written, so the node keeps on
    disk that it began and answers `already_ran`, with no `calls`. When it cannot keep or
    read that record, it does not run the mission: `not_recorded`. It keeps the last 500
    of those attempts.
  - With no `attemptId` everything is as before it, but that a mission's end brings the
    `calls` it made. Once a cloud names the attempts of a run, it names them in every order
    of it.
  - A node that does not announce it drops the field and sends none back; its `orderDigest`
    is then another, and an approval that covers the field is refused. So the cloud sends it
    only to a node that announces it.
- **Whether a mission may be tried again by itself.** Each call is counted when it begins, as
  `failed` until it is answered well, so `calls` also has those a stop cut short. With an
  `attemptId`, a mission that began always brings `calls`, `[]` when it made none.
  A tool that **may write** is one the operator approved, or one of the agent's own servers
  that `missionToolClass` does not call a `read`: the operator gave the agent that server, so
  the mission needs no approval for it.
  - `calls` without one that may write: none was called.
  - `calls` with one, `ok` or `failed`: it may have done its work. Do not repeat it alone.
  - No `calls`: this process of the node did not begin it. If the order was sent only once,
    nothing was called. If it was sent more than once, suppose that it was.
  - No `nanobot.done` at all, or one with no `attemptId` and no `calls`: not known, so suppose
    that one that may write was called, when the mission names any.
- A lost connection stops no run. `nanobot.cancel` does, and answers `cancelled`.
  After 10 minutes, or its own `seconds`, a run ends with `timeout`.
- The error `limit` is no end: as many wait as may, so send it again later. Two
  run at once, and none starts while agents' turns take all their places.
- Other errors: `cli_missing`, `cli_login` and `cli_outdated` (see CLI profiles),
  `cli_error`, `node_error`. No message quotes an item, an answer or the CLI.
- An agent hears of a result as input from the source `nanobot`: data.

**Tools of a run.** None, unless the order brings `tools`; then only those, and
every other one is refused, the CLI's own included. Each kind is a capability of
its own, announced by a node where it works.

- `nanobots.web`: `tools.web` lets the run search the web and open pages.
  `since` asks for what was published from then on. A page is opened by the
  node, over http(s), never at an address of the computer or of a private
  network, after a redirect either, and only one that a search or a page gave, or
  that is on a site the instruction names: what the model knows could leave in one
  it puts together. Nothing private goes with it: an order with
  `web` and `items` or `answers` ends with `web_with_private`, and
  such a run never ends with `ask`. `no_web`: the CLI here cannot search, or
  does not ask the node before it does; the node's next `hello` no longer
  announces it.
- `no_tools`: the CLI did not take the run's tools.
- `limits` are `calls` (20), `seconds` (600) and `tokens` (200,000): what the
  model reads for the first time and what it writes, not what it reads again. At
  one no call is made any more and the run is told to answer with what it has;
  `nanobot.done` names it in `reached`, as it does when every call was made. For
  `seconds` that is a minute before the end (a third of the time, when that is
  less), which is `timeout`.
  `no_answer`: it went on calling. `usage.inputTokens` of a run with tools counts
  the same way.
- `calls` in `nanobot.done` counts each tool's calls that were made, never what
  went in or out: `web_search` and `web_open` for the web, an MCP
  server's tool by its own name. A mission's say the `server` too, and count as failed a
  call that got no answer.

**A run as its agent** (`nanobots.agent`). An order with `agent` runs as that
agent: its `prompt` after the CLI's own system prompt, then the job; its MCP
profile's servers, the devpit Agents MCP and the `connections` the order names,
and nothing else. The CLI's own servers of the operator are never loaded as
such, whatever `loadCliServers` says; a mission may name tools of them, below. Its conversation is its own: no `--resume`,
nothing kept after it (`--no-session-persistence`), none of the operator's
settings, an empty folder. It does not take its agent's turn.

- Its process is of the category `nanobot`, which has no tool of the devpit
  Agents MCP at all: it saves no memory, messages nobody and starts no work. The
  devpit MCP must still be connected (`no_tools`).
- Of a connection it sees only the tools that read, and a write is refused,
  never asked about. The cloud's relay refuses it too.
- With nothing private (no `connections`, no profile servers) it may also have
  `tools.web`; otherwise `web_with_private`. It never brings `items` or
  `answers`: `agent_with_items`.
- It answers a `result`, or `unable` with a `reason` when the job cannot be
  done; it cannot `ask`. An answer of another shape is asked for once more.
- `limits` hold as for a run with tools, except that at `tokens` the run is
  stopped at once (`tokens`), as at `seconds` (`timeout`): the servers it calls
  are not the node's, so nothing else can hold it back.
- Stopped by `nanobot.cancel`, a limit or `no_answer`, `nanobot.done` brings
  `partial`: the end of what it wrote, at most 4,000 characters, as plain text
  with nothing hidden in it. Show it as text.
- **The CLI's own servers in a mission** (`nanobots.cli_reads`). A tool in
  `mission.tools` whose server is not in the profile is one of the operator's CLI,
  only with `mcp.loadCliServers`, not in `cliServersOff`, and with
  `devpit-node mcp cli-servers allow` (`mcp_not_allowed`). The server must be a remote
  one over https that the operator added (`no_tools` otherwise). The run is given its
  address alone, the CLI holds its login, and no other server or setting of the
  operator's comes with it. `missionToolClass(name)` says what may be done with each of
  these tools, on both sides: `read` goes, `ask` needs the operator's approval (below),
  `never` is refused, approved or not. The open web is looked at first, in the tool's name
  (`fetch_uri`, `fetchURLHTML`, `search_google`, `search_online`) and in its server's
  (`mcp__web__search`): `never`. So is a `fetch` of nothing in particular. So is a second action joined to
  a read (`list_and_delete`, `get_e_apagar`). A read that goes on with what may be a write is
  `ask` (`search_reindex`), and so is `open` after a read (`list_open_issues`). What may not go is `mission_invalid`, and the CLI
  refuses what the mission does not name.
- **Tools the operator approved by name** (`nanobots.approved_tools`). For a mission with
  tools that are `ask`, `agent.missionTools` brings `{grant, keyId, signature}`, beside
  `mission` and never in it. The grant (`missionToolsGrant`) is signed as an approval of a
  connection is, over the UTF-8 bytes of `canonicalJson(grant)`, with a key the node trusts:
  - `kind` `nanobot.mission_tools`; `id`, the grant's own; `approvalId`, what the operator
    approved; `runId`, `nanobotId`, `agentId`, `nodeId`; `cliProfile`, `default` when the
    order names none, and an order with more than one profile is refused; `issuedAt` and
    `expiresAt`, at most five minutes apart.
  - `tools`: exactly the mission's tools that are `ask`, no more and no fewer.
    `missionToolsBy(tools, configured).ask` gives them, where `configured` are the names of
    the order's `mcp.servers` for that computer.
  - `orderDigest`: the SHA-256, in hex, of the UTF-8 bytes of `missionOrderText(order)`, for
    the order exactly as it is sent. Anything the sender still changes after it, such as
    `cliProfiles` or a connection's token, makes the node refuse it. So does a field that
    node does not know.
  - The node uses it up on arrival, on disk, before the run waits for its place.
  - With an `attemptId`, **each attempt has one grant**. The same attempt sent again brings the
    grant it had, never a new one. A node that started again answers `already_ran` once the
    attempt began, whatever its grant, and `approval_invalid` when only the grant was used;
    both with no `calls`. After `limit` or
    `disk_full` the grant may be used up: send a new attempt with a new one.
  - With no `attemptId`, each time the order is handed out it has a new grant, also after
    `limit` or a lost connection. While the run goes on, or once it ended well, the order sent
    again is the same work and its new grant is not used. One that ended with an error is
    tried again under a new grant, and told the same end under the same one.
  - `issuedAt` may be up to five minutes ahead of the computer's clock. On a computer whose
    clock is that much behind, a grant of five minutes can still be taken about ten minutes
    after it was signed. It is good once all the same.
  - `approval_invalid`: the approval is not good here, for this order, now or any more.
    `mission_invalid`: a tool is `never`, or `ask` with no approval. `mcp_not_allowed`: the
    computer does not allow the CLI's own servers. It is checked again when the run starts.
  - An unreadable grant makes the whole order unreadable, which is not answered.
  - The approval is of names. The node cannot tell what a tool does, with which arguments,
    nor that the server at that name is the one the operator had in mind: it checks no
    fingerprint of the server's address.
- **A tool's name in a mission** is `mcp__SERVER__TOOL`. The server's name goes up to the
  first `__`; the tool's own may have more, as one behind a gateway does
  (`mcp__gate__mail__read`), and the last part is what says that it reads. A node before
  0.3.33 cannot read an order with such a name, and does not answer it.
- `no_agent_runs`: this node does not run them; it then does not announce
  `nanobots.agent`.

## Read-only sessions (gone)

Every session is a whole Claude Code. A node before 0.8.0 announced `session.read_only` and
took `readOnly` and `readFolders` in `session.start`; one since then announces neither, takes
both and ignores them, and the session opens at its level as any other. The cloud no longer
sends them, nor the level `read-only`. `readOnly` and `refusals` in `session.state` come only
from an older node.

A prompt whose call the node could not tell has no `ask.request`. It has
`ask.unread`, why, as a code, and `ask.shown`, what the terminal shows of it, unless
that may hold a secret. No agent or rule approves such a prompt.

## Specialists (since 1.2)

Ready-made agents devpit signs (ADR-0012). Both sides announce `specialists` (in
`hello` and in `welcome.capabilities`): without it on either, nothing below is
sent. The cloud carries packages, lists and clicks; it signs no package.

- **Install.** `specialist.install` brings the signed `package`, the newest
  `withdrawals` list and an `approval`: the operator's click, signed by the
  cloud with its approvals key, for this package by its digest. It lives 5
  minutes and is used once. `runtimes` in it names the container images to
  download, whose size the operator saw; nothing is downloaded at any other time.
- **Run.** `specialist.start` brings a click for one `runId`, folder and
  `paths`. `scope` is the agent's and is always there: without it the order is
  refused. The same `runId` again is the same work.
- **Repeat.** `repeat` in the click names the earlier run whose confirmed attacks
  run again, and goes only to a node that announces `specialists.repeat`. None
  does yet: such an order is refused with `repeat_unsupported`.
- **What stays here.** The code and the whole report. `specialist.done` brings
  `counts`, and `findings` only when the click said `share`: no code in them, and
  their text is data. `notTested` is no good news; show it apart.
  With `ok`, `report` is the folder here that has it whole, shared or not, while
  the run is among the last 20. A finding's `ref` names it within its run only.
- **Nothing runs without an isolated environment**: Docker on this computer, that
  its account may already use. `specialist.state` says whether there is one
  (`sandbox`), or in `missing` why not. Ask `specialist.check` before the
  operator clicks: it says all a run needs that is not there, and the `runtime`
  an install would download.
- **Parts.** The answer also brings `parts`: folders of the last commit to choose
  `paths` from, each with how many `files` a run on it reads. Only paths and
  numbers, never a file's name; a path is data. None is inside another, the
  largest come first, 200 at most, each path 200 characters at most. A run reads
  up to 200 files in up to 20 paths, so a larger folder is split into its
  folders; one with none to split into is named whole, with its real number. What
  groups packages (`apps`, `crates`, `libs`, `modules`, `packages`, `services`)
  is split too. `partsLeft` says how many files are in no part: loose beside
  folders, past the 200 parts, or under a name no run takes. Hidden files, links,
  submodules, and dependency and generated folders are neither a part nor in
  `partsLeft`, but such a folder inside a part counts in its `files`. Without
  `parts` (an older node too) the commit was not read, as when it is too large or
  too many checks came at once; an empty list has nothing
  to propose.
- **The last commit is what is attacked.** Changes not committed are not seen;
  `commit` in `specialist.done` says which it was.
- What keeps one from running (`missing`, or the `error` of a run): `sandbox`,
  `sandbox_unproven`, `runtime`, `tool`, `cli`, `cli_login`, `git`,
  `repository`, `language`, `dependencies`, `path_missing`, `too_large`.
- Refusals: `approval_invalid`, `specialist_bad_signature`,
  `specialist_unknown_key`, `specialist_withdrawn`, `specialist_missing`,
  `permission_mode_refused`, `folder_not_allowed`, `outside_scope`, `platform`,
  `download_altered`, `download_failed`, `tool_failed`, `repeat_unsupported`. A run also ends with
  `timeout`, `disk` (it used too much of it), `disk_hidden` (what its tests
  wrote could not be measured), `interrupted` (the node stopped) or
  `attack_failed`.

## Memory (since 1.2)

With `memory.cloud` announced by both sides (in `hello` and in
`welcome.capabilities`), the cloud keeps the agents' memory (its ADR-0015). The
node keeps none: it forwards the `memory_*` tools as `tool.call`, masks secrets
first, and says what only it knows. Without it on either side the node keeps
the memory itself, as before, and nothing below is sent.

- **Tools.** Their args are `cloudMemoryArgs` (`packages/protocol/src/memory.ts`):
  those in `TOOLS`, and `title` (120), `keywords` (12 of 40) and `quote` (500,
  the operator's exact words) on `memory_save` and `memory_update`; the category
  `howto`; `id` on `memory_context`, to open one memory whole. What the cloud
  makes of them is its word: a quote it does not find in the operator's
  messages is not theirs.
- **`tool.call.memory`**, on a `memory_*` call and on a session's `report`
  (the cloud keeps a finished one in its project's memory), filled by the node
  and never by the model:
  `outside: false` only when the node knows every tool the calling CLI
  conversation called, and none read a page, a service, a server of others or a
  NanoBot's result, and no message of it came with a document; absent means it may have. `project`: a session's folder is
  in its project's.
- **What a turn or session starts with**, `memory {always, fresh, whole}` on
  `turn.start` and `session.start`, at most 1,200, 2,800 and 2,800 characters.
  `always`, the operator's standing words, goes with the process's
  instructions, as is. `fresh`, what this CLI conversation was not told yet,
  goes with the input as data. `whole` is all of it: the node gives it in place
  of `fresh` when it begins a new conversation though `cliSessionId` named one.
  With `memory` the node adds nothing of its own.
- **`compacted`** (a `turn.event`, `trigger` `manual` or `auto`): the CLI
  compacted the conversation, so what it was told may be gone; the next turn is
  told it again.
- **A turn whose conversation is compacted before its CLI starts** says an empty
  `text_delta` as that begins, so that the cloud knows it as begun and may cut it
  short. A turn of the operator's own message does not: its CLI was not given the
  message yet. One that waits for the compaction of an agent at rest says `queued`
  (`limit`, `ahead` 0), as one that waits for a place does.
- **Secrets.** The node refuses a save that may hold one (`secret`), and the
  cloud does again.
- **Offline.** Only `memory_save` waits, at most 100, each with the same
  message `id` and sent once the node is back; the cloud takes one up to 24
  hours after it was made, and answers a repeated id with the memory it kept.
  Every other `memory_*` call answers `unavailable`: never "nothing found". The
  saves that wait are dropped when the node is paired with another account.
- **`memory.summarize`**, to a node that announces it: the node sums up `said`
  (60 at most, 4,000 characters each, oldest first, data) carrying on from
  `previous`, in `lang`, with the order's `model`, in a process of its own with
  no tool, no MCP and an empty folder, as a NanoBot. It answers
  `memory.summarized` with the same `summaryId`: `ok` with a `summary` of 2,000
  characters at most, or `error` (`cli_missing`, `cli_login`, `cli_outdated`, `cli_error`,
  `node_error`, `limit`, which is no end: send it again later). The same `summaryId` again is
  the same work.
- **`memory.review`**, to a node that announces it, runs in the same way and at the same
  priority, after every turn and session. What a tool answered is never in `said`, only whether
  it worked. A proposal names the `refs` it rests on; one that is not of this shape, or may hold
  a secret, is dropped by the node. It answers `memory.reviewed`, with `unreadable` when the
  model gave no list.

### A full node (since 1.2)

The node runs as many sessions and turns as its limits and memory allow. To a
cloud that announces `queue` in `welcome.capabilities` it says what waits, once: a turn with the event `queued {reason, ahead}`, a session with the
same on its `starting` state. `reason` is `limit` (as many run as may),
`memory`, or `load` from nodes up to 0.8.8; `ahead` is how many of its kind
start before it. Nothing else is sent about a turn until it starts, and its clocks count from there.

Order: `operator`, `agent`, `schedule`, `background`, first come first served
in each; what waited 5 minutes moves up one class, never among the operator's.
What comes for a person of a team (`personId`) with the class `operator` goes
after the operator's own. The last turn place (of 2 or more) and session place
(of 4 or more) are kept for the operator alone. `turn.cancel` and `session.stop` take out what waits. A
dropped connection drops the turns that wait, without a word: the cloud sends
them again. Sessions that wait stay, up to an hour, and so do NanoBots, of which
the cloud is told nothing until they end. Everything the node checks
at a start is checked when it leaves the queue.

Refused with `limit`: what does not fit while the cloud does not know `queue`,
what is past the queue's size (100 entries, 20 of them the operator's) or that
hour, and a turn that waits when the operator's own message to the same agent
comes: send it again.

Refused with `disk_full`: anything that asks to start, or waits to, while the
computer has no room to write its files. It is an end like any other error.
`devpit-node status` names what the computer is short of.

**A turn outlives its connection** (since 1.2, `turn.keep` in `hello` and in
`welcome.capabilities`). Without it on either side, a dropped connection ends the
turns that run, and the cloud fails them as `node_lost`. With it:

- What runs goes on for `TURN_KEPT_SEC` (10 minutes) without a connection. Past
  it, or when the node restarts, it ends and never runs again.
- `hello.turns` names the turns that still run and those whose end the cloud may not
  have heard. After `welcome` the node says the end of these again; the cloud takes
  the first and ignores the rest. A refusal (`busy`, `limit`) or a cancelled end is
  never said again.
- The cloud goes on with the turns named, those it had put back in its queue too, fails its other running ones on that
  node, and answers one it ended meanwhile with `turn.cancel`.
- `turn.start` of a turn that ended here lately is answered with that end, in
  place of `already_ran`.
- While away, `text_delta` is not kept to be sent, but for the empty one that says a turn compacts
  its conversation, and tools the cloud answers fail.

## Pairing (ADR-0011)

A device grant over HTTPS JSON, in the style of devpit.app's `device_grants`
(schemas in `packages/protocol/src/pairing.ts`):

1. `devpit-node pair` creates the node's Ed25519 key pair and calls
   `POST <cloud>/api/node/grants` with `{ protocol, publicKey, name, os, arch,
   version }`. The cloud stores a grant (user code, hashed poll secret,
   expiry) and answers `{ grantId, userCode, verificationUri,
   verificationUriComplete?, pollSecret, interval, expiresIn }`.
2. The node prints the user code (`ABCD-EFGH`, devpit.app's alphabet) and the
   verification URL. The operator signs in on the web and approves that code.
3. The node polls `POST <cloud>/api/node/grants/poll` with `{ grantId,
   pollSecret }` every `interval` seconds and gets `pending`,
   `slow_down` (new interval), `approved` (`nodeId`, `accountId`, `token`),
   `denied` or `expired`. Errors answer `{ error }` with a non-2xx status.
   The answer never carries device keys: a key the cloud alone vouches for is
   not a trust root (ADR-0003). Enrolling a device on a node is a later flow,
   verified on the node itself.
4. The node stores the token and ids in `~/.devpit-node/credentials.json`
   (0600), next to its private key (0600).
   Device keys verify allow-lists once passkeys exist.

No code is typed from the web into the node.

Unpairing (`devpit-node unpair`, or the local page) calls `POST
<cloud>/api/node/revoke` with the node's own Bearer token and an empty body:
204 once revoked, 401 when the cloud already refused that token. The node then
deletes its token and key whatever the answer was, and says so when the cloud
may still take the token.

`refused: revoked` is the one refusal that ends work. The node then ends its
turns, NanoBots, summaries and attacks, and its sessions as a `session.stop`
does: their conversations and files stay on the computer. It takes nothing more
from that cloud, also after a restart, until it is paired again
(`devpit-node pair --force`). Send it only for a computer or a token the
operator revoked. One that was away learns of it when it connects again: its
work goes on until then. After any other refusal, an error of the cloud, or with
no network, sessions, NanoBots and attacks go on.

## What stays where

`DATA_PLACES` (`packages/protocol/src/placement.ts`) is the one list; the
node's local page and the web both show it.

| Place | What |
|---|---|
| Only on the computer | The CLI login (never read by the node), the node's private key and token, secret values, allowed MCP commands and origins, project files, full CLI transcripts, the node's other choices with the local page's language and theme |
| Set on the computer, shown on the web | Allowed folders, web typing, permission levels, the Assistant's consent, what was detected (`clis`, `cliProfiles`, `tmux`, `checks`) |
| Kept in the cloud | Agents, tasks and schedules; projects (name, folder path, repository address, learned profile); conversations; the agents' memory; turn activity, with the text tools returned; sessions (folder, state, messages, the prompt waited on, the last lines of the screen at the end); approvals; connected services, which agents may use them and what each call was, without its content; MCP profiles with secrets by name; the node's name and limits; a hash of its token, its public key and the address it paired from |
| Passes through, not kept | The live terminal, a session's screen when asked for, a repository's branch, commits and pull requests when its project is opened, and the folders the operator uses in Claude Code and Codex: those the allow-list opens and the number of the others, whose paths go only once the operator allows it on the computer |

## Signatures

Approvals are signed by the cloud from the operator's click (Connections,
above). Allow-lists are WebAuthn assertions made by a device over a
canonical JSON of the payload plus a nonce. The node verifies them against the
public keys of devices enrolled on the node through a flow it verifies itself
(ADR-0003, amendment), never against keys from the pairing answer. Later
device additions must be signed by an already enrolled device. In the MVP no
device is enrolled, so signed allow-lists are refused.

## MCP profiles

A turn or session carries its resolved MCP profile (ADR-0009). The node
writes the process's MCP config with the devpit Agents MCP first; a profile
server may not take its name, and names are unique. These rules keep the cloud
from running code or moving secrets on its own (ADR-0003):

- A **stdio** server runs only when the operator allowed its exact command,
  arguments and environment on the node (`devpit-node mcp allow`). Otherwise
  the launch is refused with `mcp_not_allowed`, and the error names the
  command to allow. Variables that load code, pick a package index, change
  trust or make a shell run a command (`LD_*`, `NODE_*` but `NODE_ENV`,
  `PYTHONPATH`, `PIP_*`, `HTTPS_PROXY`, `PS4`, `PATH`, ...) are refused in a
  profile's `env`. The command is an absolute path or a name on `PATH`, and a
  `${secret:NAME}` goes only in `env`, never on the command line.
- A **session** always loads the CLI's own MCP servers (the operator's, as in
  their own terminal), with the profile's servers added; `loadCliServers` is
  for turns. Another server's tools still ask below `auto` (the level guard).
- In a turn, `loadCliServers: true` (drop `--strict-mcp-config`) is honored only when the
  operator allowed it on the node (`devpit-node mcp cli-servers allow`);
  otherwise the launch is refused with `mcp_not_allowed`. Their tools run in a
  turn only as far as the operator's own Claude Code rules allow them, but for
  `connectors`.
- `turn.start.connectors` (since 1.2, to a node that announces `cli_connectors`)
  is the cloud's word that the operator's own request is behind the turn, with the
  agent's `level` and its choice for `writes` (`free` or `ask`). The turn then reads
  with the CLI's own servers unasked, and writes by itself only at `full` with
  `free` under a ceiling of `full`; any other write asks with an
  `approval.request` of the kind `cli`. It counts for an input of source `operator`,
  or a `report` from the operator (their click), and for no person of a team.
- `connectors.deletes_ask` (since 1.2, in `hello.capabilities`): what the node recognises as
  deleting with one of them asks at every level and choice, in a turn (`approval.request`) and in
  a session opened since (the CLI's own question). It goes by a verb in the tool's name, by
  `destructiveHint: true` (turns only, as the server was when the turn began or the call was
  asked about: a session's hook is not told it) and by arguments that
  plainly say so (`action: "delete"`, `DELETE FROM`). A turn that began anywhere but with the
  operator has nobody to ask: there it is refused, and the agent told why. A tool that deletes and says it in none of
  these is not recognised, and follows the rules above: do not promise that every delete asks.
- With them, on Claude Code and not for a team's person, a turn has `skills_list` and
  `skill_read` (`docs/mcp-tools.md`). Their steps carry the arguments and an empty result, an
  error's too: the text of a skill is never sent. A `file` asked for outside the skill is refused
  and left out of the step.
- `session.start.connectorWrites: "ask"` has a session ask before it writes with
  one of them at any level. Not for a tool the person let run unasked on that
  computer, nor for a known read of a server the node found to be itself
  (`KNOWN_READERS`): what a server says of its own tools is never enough.
- `cliServersOff` (since 1.2) names servers of the CLI's own that a process does
  without: they are not started. In a turn it counts with `loadCliServers`; in a
  session, always. A name the process gets from the profile, from connections or
  devpit's own stays.
  What the CLI would start in the place of one left out (a plugin's copy of it) is
  left out too; when the node cannot tell which, a session loads none of the CLI's
  own. A turn asks its own CLI what it has before it tells it anything, and leaves
  out alone what may stand in for one switched off, or be taken for a server it is
  given (`claude_ai_Mail` for `claude.ai Mail`).
- `mcp.state` takes 64 servers, or 256 with how each was and whether the last try
  at the list failed, to a cloud that announces `cli_connectors`. Up to 256 names go in
  `cliServersOff` to a node that announces it.
- An **http** server's URL is https, or plain http only to a loopback host. A
  `${secret:NAME}` is resolved into an http server only for an origin the
  secret was allowed for (`devpit-node secrets set NAME --for ORIGIN` or
  `devpit-node secrets allow NAME ORIGIN`);
  otherwise the launch is refused with `secret_not_allowed`. Any other
  `${...}` in an http server's URL or headers is refused with
  `invalid_secret_ref`: the CLI would fill it from the node's environment.
- An **http** server runs only when the operator allowed its origin on the
  node: by binding a secret it uses to that origin, or outright
  (`devpit-node mcp allow-origin ORIGIN`). A turn uses a server's tools
  unattended, and a name may point at the node's own machine or network.
  Otherwise the launch is refused with `mcp_not_allowed`, and the error names
  the origin to allow.

## People of a team (since 1.2)

A node announces `people.apart` when it keeps the people of a team's computer apart
(ADR-0015). It tries to cross its own barrier on each start, and announces nothing
when it is not sure.

- `turn.start` and `session.start` may carry `personId`, opaque to the node, also
  when a session is opened again. Without it the work is the operator's own, as
  before. The cloud sends it only to a node that announces `people.apart`.
- Work for a person never runs without the barrier. The errors, in `turn.done` and
  in `error`:

| Code | Meaning |
|---|---|
| `people_not_apart` | This computer does not keep people apart, or no longer does |
| `conversation_of_another` | The conversation was begun by another person |
| `person_leaving` | Their folder is being deleted |
| `folder_too_broad` | The folder holds the owner's home or the node's files |
| `cli_profile_unavailable` | The agent asks for a CLI profile alone; a team has one login |

- With `people.parallel`, announced only beside `people.apart`, one agent takes a
  turn of each person at the same time, each in folders of their own. Two turns of
  one person for one agent are still `busy`, and so are two of one conversation.
- `person.left` ends what runs for the person and deletes what was kept of them.

## Agents on another computer

Since 1.2, with `agents.placement` announced on both sides:

- The Assistant may name `nodeId`, another computer of the account, in `agent_create`
  and `project_create`, and `cliProfile`, a CLI profile by name, in `agent_create` and
  `agent_update` (null goes back to the CLI's own login). Its node leaves the folders of
  another computer to that computer, and refuses both to a caller kept to some folders
  (`outside_scope`).
- To a cloud that does not announce it, the node offers none of these arguments and
  refuses them when they come anyway, so none is dropped without a word.
- With or without it, a node checks an agent's scope where the agent works: a scope
  folder that is a link, or is reached through one, holds nothing there, and a `turn.start` or `session.start` of
  an agent whose scope names one is refused with `outside_scope`.

## Files and pictures in the chat

Since 1.2:

- With `files.read` on both sides, the cloud may ask with `file.query` for a file an
  agent read or wrote. The node reads it only when a session of that agent on this
  computer read or wrote it with Claude Code's own file tools (`Read`, `Write`, `Edit`,
  `MultiEdit`, `NotebookEdit`) and the call ended well, which the session's hook tells
  the node. A path in a text, in a tool's result, in a shell command or from the cloud
  never counts, and neither does a person's own session. What a session's subagents
  opened does. The list is a convenience: it says what is worth offering, and is not
  what protects a file. The checks made when a file is asked for are, every time. For a
  command that a session runs has that session's token and could name a file no tool
  opened, and one that runs as the same user of the system could take another session's
  token from the node's folder and name one for it. The file then still opens only for
  the account and the agent of the session whose token it is, in that agent's folders,
  and who told the lie is answered nothing. A token alone speaks for no other session.
  The list is in memory: a node that starts again has none, and one whose agent's scope
  is not known yet does not open. When asked, the node checks: inside the scope the
  agent has now and the allow-list, a plain file with one name, no link on the way. It
  never reads a file that may hold a secret by its name (`sensitive`), hides in a text
  what looks like one, as far as it can tell, and lists no folder. Otherwise `refused`
  says why: `not_allowed`, `not_found`, `sensitive`, `too_large`, `not_supported` or
  `rate_limited`, when the cloud asks too often.
- Text (`text/markdown`, `text/plain`, `application/json`) comes as UTF-8 up to 512
  KiB, then `truncated`; a picture (`image/png`, `image/jpeg`, `image/webp`,
  `image/gif`) as base64 up to 700 KiB, past which it is `too_large`.
- With `input.images` on both sides, a turn may take up to four pictures: each comes
  first in a `turn.image`, and `turn.start` names them in `input.images`. The node
  keeps them in memory a minute at most, checks each is the picture it says, and ends
  the turn with `image_missing` when one did not come. A session never takes one.
- With `input.files` on both sides, a turn may take up to four documents, 8 MiB in all
  (decoded): PDF, or UTF-8 text (`text/plain`, `text/markdown`, `text/csv`,
  `application/json`) of up to 256 KiB each. Each comes first in up to 16 `turn.file`
  parts, of up to 700 KiB of base64, and `turn.start` names it in `input.files`: `fileId`,
  `name`, `mediaType`, `bytes` and how many `parts`. The node keeps them in memory:
  each part gives all the documents of its turn one more minute, up to ten from the turn's
  first part. It goes by their bytes for what they are, and ends the turn with
  `file_missing` when one did not come whole or is something else: text in another
  encoding too, so the cloud sends UTF-8. What a document says, and its name, reach
  the agent as data. A PDF goes to the CLIs of `PDF_CLIS`; with another, the turn ends
  with `file_unsupported`, so the cloud says so before it is sent; so does a turn that
  is not the person's own message (`source` is not `operator`, or `from` is an agent). Parts
  not yet named by a turn are given up when the turn is cancelled or withdrawn and when the
  connection drops: the cloud sends them again with their turn. In the turn that brings a
  document a connector's write is always asked about; in the later ones of its conversation
  the agent's own level says, as after a mail it read. The conversation counts from then on
  as one that read from outside (`tool.call.memory`). On OpenCode the
  model may take none: OpenCode then has it tell the person. A session never takes a document.
- With `memory.places` announced by the cloud, `memory_save` takes `projectId` (with
  `scope: project`) and `companyId` (with `scope: company`); the cloud decides which the
  agent may write to. Without it, the node offers neither and refuses them.
- `turn.done` carries `measured` for a turn that had its place on the computer: the
  milliseconds it waited there, was prepared, had its conversation compacted (with
  why: `tools` or `long`), opened the CLI, took to its first words and took in all; the
  tokens read from and written to the cache, the calls to the model, and the context of the
  first and the last. Numbers alone; a part that did not happen is left out.
- `turn.done` carries `startId`, the envelope `id` of the `turn.start` it ends, so a
  turn started again under its `turnId` is not ended by what ended the start before.

## What only the person can do

Since 1.2, with `actions.local` announced on both sides (ADR-0017). The cloud sends
`action.ask`; the computer's own window shows it, and only the person there answers.

- `wanted` is a key an http server of the agent's profile names (`secret`), the key of a
  service with an API (`service`: `host`, `header`, `check`, `agentId`, `taskId`) or a CLI's
  login (`login`). What the agent wrote is shown as the agent's.
- **A value never leaves the computer but to the address the person confirmed.** No message
  has a field for one, and no message keeps, reads, extends or replaces a key. The cloud may
  only end one sooner, with `action.drop` and `key`.
- `done` is said once the node checked it: the service refused without the key and took it
  with it, or the CLI says it is logged in. Kept and not proven is `unchecked`.
- The key of a service is used by `service_call` alone, for the agent and the task that
  asked (or all the work of that agent, if the person ticks it), until its last day. The
  tool goes to https on the web only, follows no redirect and takes no header of the agent.
- A call that asks goes in `approval.request` with `action.kind` `service` (`host`, `keyId`,
  `tool`, `argsDigest`), its `args` being `{host, calls}`. Its grant has that kind, the
  task and the same key, and one use. There is no approval beforehand for it, and the cloud
  shows the calls whole or refuses.

## Suggested folders

With `folders.suggest`, announced by the node, the cloud may ask with `folders.query`
which project folders the operator already works in, to offer them as projects. The
node answers with `folders.found`, or with `error` (`subject` the `queryId`).

- The node looks at the sessions Claude Code and Codex keep on the computer and takes
  from each only the folder it was opened in (`cwd`) and when the file last changed.
  Nothing else of a session is kept, sent or logged. A file in a form it does not know
  gives no folder and no error.
- A folder is named by its real path, as the root of its repository, and a worktree as
  its main checkout where the files of git tell. One that is gone, the home itself,
  the node's own folders, those of the CLIs and temporary ones are left out.
- `allowed` is what the allow-list says of that final path. **Folders outside it are
  only counted (`outside`)**: their paths go only after the operator runs
  `devpit-node folders suggest allow` on the computer. It is off by default, read again
  for every answer, and no message turns it on. The count is told either way.
- The allow-list is read again too, so a folder just taken off it is not named. An
  answer goes at once or not at all: it never waits for the next connection.
- Nothing here opens a folder: the allow-list never grows from it. The cloud works out
  for itself which folders are open and never takes the node's `allowed` alone.
- One look runs at a time, for two seconds and 32 MB at most. What a limit leaves out
  makes the answer `partial`. The cloud keeps an answer in memory for a minute.

## What a computer keeps

Since 1.2, with `agents.cleanup` announced on both sides:

- Ten minutes after it starts, and then once a day, the node asks with `agents.kept`
  which of the agents it keeps something of are gone. Away from the cloud, it asks at
  the next `welcome`.
- The cloud answers with `agents.removed` and the same `queryId`: only agents it
  deleted for good. No answer and an empty one mean the same: nothing is deleted, and
  the node asks again the next day.
- The node takes one answer to each question, and leaves out what it did not ask
  about. An agent with a session or a turn open keeps everything until a later day.
- It deletes the agent's folder, and the Claude Code conversations it wrote down as
  that agent's, where Claude Code keeps what ran in that folder. Projects, the
  conversations of sessions in them, and any other conversation stay. What is kept for a
  person of a team goes with `person.left` instead.
