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

| Capability | Claude Code |
|---|---|
| `resume`: goes on with a conversation after its process ended | yes |
| `interrupt`: stops an answer and keeps the process | no: the node ends the process, and the next turn resumes |
| `compact`: shortens a conversation when told to | yes |
| `asksPermission`: asks the node before a tool runs, in a turn | no: turns have only the tools they are given |
| `folderLimit`: what holds it to its folder in a turn | it has no tool that reads files |
| `ownServers`: has MCP servers of its own, and says how they are | yes |
| `turnTools`: its own tools a turn may start with; any other ends it | the one that finds MCP tools |
| `reportsUsage`: tokens, and cost where the CLI tells it | yes |

A `no` states what the node uses today, not all that the CLI could do. It turns
to `yes` with the code that uses it and its test.

### Tests
- One set of contract tests runs over every engine: new conversation, resumed,
  one not found, interrupted, a process that dies, garbage in the output, usage,
  and a start with a tool it was not given.
- It runs over Claude's engine with the fake `claude`, and over a fake engine
  that has nothing of Claude Code's. The fake also runs turns and NanoBots, which shows
  that they hold nothing of Claude's.

### The wire
Nothing changes. `agent.cli` already names the CLI; one with no engine here is
refused as today (`cli_unsupported`). The cloud hears of an engine only when it
can be used.

## Left for later: sessions in the terminal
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
- `mcp/launch.ts` keeps writing one neutral set of servers; putting it in the
  form a CLI reads becomes the engine's when a second one needs another form.
