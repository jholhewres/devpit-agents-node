# ADR-0013: A CLI is an engine behind one interface

Status: Accepted (2026-12-19). Refines ADR-0004.

## Context
What the cloud and the node say to each other about a turn is already neutral
(`turn.event`, `turn.done`). What runs it is not: `turns.ts`, `nanobots.ts` and
`memory/summarize.ts` build Claude Code's command line, read its stream and know
its login. A second CLI would be an `if` in each of them.

## Decision

### The engine
- An **engine** is how the node runs one CLI. It lives in a folder of its own
  (`claude/`) and is the only code that knows that CLI's arguments, output,
  files and login. Claude Code is the first, and behaves as it did.
- `engine.ts` holds the interface, in the node's words:
  - `login(names)`: the login a process runs with, or why there is none;
  - `open(spec, spawn)`: starts the CLI for a turn or a NanoBot's run, in a new
    conversation or in the one `spec` names. It writes no file and starts no
    process by itself: the supervisor's `spawn` does, so each process is written
    down and ended as today (docs/runtime.md);
  - the process that gives: `send(text)`, `items` (its events, as they come),
    `interrupt()`, `end()` (nothing more will be said to it) and `exited`;
  - `compact(spec, spawn)`: shortens a conversation that nobody is using.
  - `refresh` and `readOutside`: what the node needs of a kept conversation, whose
    format only the engine knows.
- An engine reports what its CLI says it started with: tools, servers and
  permission mode. The **node** judges that, in one place for every engine, and
  ends what started with more than it was given (ADR-0003). An engine cannot
  decide that its own CLI is isolated.
- Limits, the queue, tokens, MCP configuration, what is marked as data and what
  the cloud is told stay out of the engine.

### What each can do
A table says what the node may ask of each engine. The node reads it before it
asks; nothing is tried to see whether it works.

| Capability | Claude Code | Codex |
|---|---|---|
| `resume`: goes on with a conversation after its process ended | yes | yes |
| `interrupt`: stops an answer and keeps the process | no: the node ends the process, and the next turn resumes | no, the same |
| `compact`: shortens a conversation when told to | yes | no: it does so by itself |
| `asksPermission`: asks the node before a tool runs, in a turn | no: turns have only the tools they are given | no, the same |
| `folderLimit`: what holds it to its folder in a turn | it has no tool that reads files | the same, and what is left of one is denied the disk |
| `webSearch`: searches the web, asking the node before each search | yes | no: a run that needs it is refused |
| `ownServers`: has MCP servers of its own, and says how they are | yes | no: it is given only the node's |
| `turnTools`: its own tools a turn may start with; any other ends it | the one that finds MCP tools | none |
| `resumesAnywhere`: takes a conversation from any folder, so the node must know it as the agent's | no | yes |
| `secretAddresses`: keeps a server's address from the model and the disk | yes | no: a server with a secret in its address is refused |
| `reportsUsage`: tokens, and cost where the CLI tells it | yes | yes, without the cost |

A `no` states what the node uses today, not all that the CLI could do. It turns
to `yes` with the code that uses it and its test.

### Codex
- The node speaks to `codex app-server` over its input and output. It runs in a
  folder of the node's (`~/.devpit-node/codex`), which is its home too: none of the
  person's Codex settings, skills, servers or logins is seen.
- Its login is the person's own OpenAI API key, a local secret named
  `CODEX_API_KEY`. It is given to the process in its environment, and the
  node writes it nowhere else. Codex keeps what a provider answers with the
  conversation, in the node's own folder: a key too, if the provider repeats it whole. A ChatGPT login is never used for this; the page
  says only whether there is one, as `codex login status` answers (ADR-0004, 2026-12-28).
- A key that is kept or removed is told to the cloud by a new connection, once nothing
  runs, waits or has its end to tell. On a node that always has work this may take long,
  with no limit: nothing is cut for it. What already runs goes on with the key it had.
- Codex does not list its own tools, so the node turns each off by name, asks for the
  configuration in force, and counts as a tool whatever is not as it was set: a
  rule of the computer's may win over the node's. It asks for the features that are on
  and for a company's rules too: with any of these, Codex does not run. The same judge as Claude Code's
  then ends the run. An item that only a tool of Codex's own makes ends it too.
- Each model comes with tools of its own: a shell, `apply_patch`, and for most only
  code they run to reach any other. The node writes Codex's own list of models again
  without them, so each calls its MCP tools directly; a model not on it is refused
  (`model_unknown`), and so is one that Codex picks. Should a tool be left, the disk can be neither written nor read.
- What runs with more than the node set is told nothing, whatever the judge is at.
- Codex keeps all conversations in one folder and resumes any of them: the node
  resumes only one it knows as the agent's own. It shows the model the address of a
  server that fails, so a server with a secret in its address is refused.
- A model may read the MCP resources of a server it was given only some tools of.
- The names that are turned off belong to a version. Codex older than `MIN_CODEX`
  has no engine; `real-codex.test.ts` runs the CLI itself against a model of the
  test's, with no account, and is run before that version or the names change. A newer
  Codex runs untested: a tool it adds is seen only once it is used, which ends the run. `doctor` warns of one
  newer than `TESTED_CODEX`.
- Of an error of the provider's, the cloud is told the type and the node's own words.
  What the provider wrote goes to the local log, without the key or a piece of it of four characters or more.

### Tests
- One set of contract tests runs over every engine: new conversation, resumed,
  one not found, interrupted, a process that dies, garbage in the output, usage,
  and a start with a tool it was not given.
- It runs over Claude's engine with the fake `claude`, and over a fake engine
  that has nothing of Claude Code's. The fake also runs turns and NanoBots, which shows
  that they hold nothing of Claude's.

### The wire
`agent.cli` names the CLI; one with no engine here is refused
(`cli_unsupported`), and never run on another. The cloud hears of an engine only
when it can be used (docs/protocol.md, Engines).

## Left for later: sessions in the terminal
A session opens the CLI with the login the person already has in it (ADR-0004, 2026-12-28), and is
held as well as one of Claude Code's. On a system where a CLI cannot be, it does not open there, and
the page says why.

`sessions/sessions.ts` still knows Claude Code. An engine for sessions needs
these apart first:

1. the interactive command line, its settings file and the permission levels;
2. the hooks that say a session is idle, asks or ended;
3. the menus and the prompt read from the screen, and how keys answer them;
4. the transcript: where it is, its format and its end-of-turn marks;
5. `guard.ts`, which judges Claude Code's own tool names and inputs;
6. the MCP proxy and the CLI's own servers;
7. resuming after a restart of the node, by conversation id and config dir.

A CLI without hooks may need another way to tell idle from busy, so that
interface is designed with a second CLI at hand, not guessed from one.

## Consequences
- A new CLI is a folder, a row in the table and a pass of the contract tests.
- The prompts stay shared. What a CLI needs said differently is the engine's.
- `mcp/launch.ts` writes one set of servers, in Claude Code's form; the engine of
  another CLI puts it in the form that CLI reads.
