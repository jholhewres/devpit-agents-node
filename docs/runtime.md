# The node's runtime

How the node keeps control of every process, timer and byte it handles, and
what that may cost. Written before the code (board card #10): a change to the
runtime starts here. What is already built is marked; the rest is the design.

## Budgets

| What | Budget | Today |
|---|---|---|
| Node idle, memory (RSS) | 80 MB | 39 MB unpaired, 53 MB paired after 73 min |
| Node idle, CPU | 0.5% of a core | 0.11% (4.8 s in 73 min) |
| One open session, beside its CLI: memory | 5 MB | 11 MB, over: its `mcp-proxy` loads the whole node |
| One open session at its prompt: CPU | none that can be measured | 0.3% of a core: one `tmux` process a second |
| 20 sessions, 10 schedules, 5 NanoBots: node process | 200 MB, 10% of a core | not measured yet |
| One hook call, all its CPU | 10 ms | 50 ms, over |
| Event loop delay, p99, under that load | 50 ms | not measured yet |
| Memory after 24 simulated hours | at most 5% over the first hour's | not measured yet |

The hook line is new. Hooks run as processes of the CLI, so the node's own
10% would never show them, yet 20 sessions with one tool call every 5 seconds
make 8 of them a second: 40% of a core at today's 50 ms, 8% at 10 ms. The load
test reports the node, its helpers (hooks, proxies) and tmux on separate lines.
A budget the load test shows to be wrong is changed here, with its measurement.

### What single operations cost

Measured on 2026-12-11 in a container with 1 CPU and 1 GB (Ubuntu 24.04, tmux
3.4, Bun 1.4.5). CPU time counts the child process, not the tmux server.

| Operation | CPU |
|---|---|
| Starting `/bin/true` | 0.9 ms |
| `tmux display-message`, one pane | 2.9 ms |
| `tmux capture-pane`, one pane | 3.6 ms |
| `tmux list-panes -a`, 20 panes at once | 3.4 ms |
| The same question to a tmux client kept open (control mode), in the node | 0.1 ms |
| Reading the table of 843 processes from `/proc` | 4.4 ms |
| Parsing 10 MB of JSON lines on the main thread | 67 ms |

| Our own small process | Start, CPU | Kept open, private memory |
|---|---|---|
| An empty Bun binary | 3 ms | 1.8 MB |
| `devpit-node hook` / `mcp-proxy` today | 50 ms | 11 MB |
| The same with a lean entry, the rest of the node loaded on demand | 9 ms | 2.0 MB |

Claude Code itself holds 135 to 376 MB on the operator's computer (6
processes). The node's share is small beside it, so the limits below count
CLIs, not the node.

## Rules

1. **Everything has an owner.** No process starts outside the supervisor.
2. **Events, then a slow sweep.** State comes from hooks and file events. One
   sweep for all sessions catches what an event missed. Nothing is asked once
   per session on a timer.
3. **A question to another program has a timeout, and a resource has one
   question pending at a time.**
4. **What found nothing new writes nothing and sends nothing.**
5. **Nothing blocks the main thread for more than 10 ms.** Files are read in
   bounded pieces, from where the last read stopped.
6. **Every queue, buffer and list has a limit,** and says so when it drops.
7. **One clock.** Long-lived timers register with it; none is per item.
8. **Closing ends what runs in a session, not what left it.**

Each rule names the test that holds it once built. They come from what devpit
desktop learned: a slow tmux that used up its threads, a poll that rewrote
what it had read, git run in every project on every question.

## The supervisor

One object in `packages/core`, made by the node and passed to its features, so
the core stays embeddable. It holds one record per thing that runs:

| Field | |
|---|---|
| `id`, `kind` | `session`, `turn`, `extraction` (a NanoBot's) or `service` (Anchored) |
| `owner` | The agent, and the task or session it works for |
| `priority` | See below |
| `state` | `queued`, `starting`, `running`, `ending`, `ended` |
| `root` | pid and start time: together they name one process for good |
| `since`, `activeAt` | When it came into its state; when it last did anything |
| `use` | Memory and CPU of the root and all under it, as last measured |

Features ask it for a slot, start through it and end through it. They keep
their own logic (what a prompt is, when a turn is over) and no process
handling. Short commands (`tmux`, `git`, `--version`) are not records: they go
through `exec`, which has a timeout and an output limit (built), at most 8 at
once.

### Who may be ended, and how

| Kind | Started as | Ended by |
|---|---|---|
| Session | A pane on the node's tmux server; outlives the node on purpose | `/exit` when idle, then SIGTERM, then SIGKILL, to its tree |
| Turn, extraction | A process group of its own | SIGTERM to the group, SIGKILL after 5 s |
| Service | A process group of its own | The same, also after 10 idle minutes; started again on demand |

A session's tree is the pane's process, all descendants, and what shares its
terminal session, looked at before anything is asked to stop: a process whose
parent ended is only found by having been seen. A program that had already
left the tree by then, with a session of its own and no parent in it, is a
daemon the operator started (a tmux server, a gpg agent). It is left running
and named in the log.

A pid is never signalled on its number alone: its start time must match. The
node never signals itself or pid 1.

### After a crash

`kill -9` on the node leaves tmux and its sessions, and the CLIs of turns.

- **Sessions** are taken back from tmux at the next start (built).
- **Turns and extractions** are ended at the next start, since nobody reads
  their output any more. The supervisor writes each group's pid and start time
  to `run/owned.json` (0600) before the CLI gets its input. For the moment
  between the two, each child also carries an id of the node's home and of this
  run in its environment; on Linux, start looks once among this account's
  processes for the same home with another run. The home matters: the dev node
  never ends production's turns. macOS has the file only.
- **What they left on disk** (MCP configs with tokens, terminal pipes, hook
  files) is removed at start (partly built).

When `owned.json` cannot be written, as with a full disk, no turn starts and
the cloud is told why. What already runs goes on.

### Not used: a cgroup per session

A systemd scope per session would count memory exactly and end everything in
one write. It would also end the daemons rule 8 protects, and macOS and a WSL
without systemd have none. It stays an option for hard memory limits if the
load tests show one session starving the others.

## Limits and the queue

Defaults come from the computer, until the operator sets their own in the web
(`limits`, which gains `maxExtractions`):

| Limit | Default | 2 cores, 2 GB | 12 cores, 32 GB |
|---|---|---|---|
| Sessions | the lower of 2 per core and 1 per 600 MB past the first 2 GB; 2 to 24 | 2 | 24 |
| Turns | the lower of 1 per core and 1 per 2 GB; 1 to 8 | 1 | 8 |
| Extractions | 1 per 4 cores; 1 to 3 | 1 | 3 |

**Memory floor.** Nothing new starts while available memory is under 10% of
the total, held between 512 MB and 2 GB. Available is the lower of the
system's and the cgroup's, so a container's limit counts. A CLI takes its
memory some seconds after it starts, so each start holds back 400 MB for its
first minute. Starting goes on again at 25% over the floor. The node never
ends something that runs to make room.

**Order.** What does not fit waits, in this order, first come first served
within each:

1. `operator`: something the operator asked for
2. `agent`: a report, a peer's message, an agent's session
3. `schedule`
4. `background`: NanoBots

- Schedules and background work never take the last turn slot, so the operator
  does not wait behind them. With a single slot there is nothing to keep back,
  and the operator goes first in the queue.
- What has waited 5 minutes moves up one class, but never into `operator`.
- The queue holds 100 entries. Past that the newest of the lowest class is
  refused with `limit`, as every start past a limit is today.
- A lost connection clears queued turns, as it ends running ones: the cloud has
  already failed them. Queued sessions stay.
- The clock is the cloud's. The node queues what it was sent and schedules
  nothing itself; on reconnecting it takes one batch of scheduled turns.

**On the wire** (since 1.2, to settle with the cloud): an optional `priority`
on `turn.start` and `session.start`, taken from a turn's `input.source` when
absent; `queued: {reason: "limit" | "memory", ahead}` on `session.state`, and a
`queued` turn event.

## Events instead of polls

| What | Today | Design |
|---|---|---|
| A pane ended | `tmux display-message` per session, every second | The pane's shell leaves a file in one watched folder; the sweep is the safety net |
| A permission prompt | `capture-pane` per working session, every second | The hook says so and the screen is read then; again each second only while it waits, as it may be answered at the terminal |
| A prompt no hook announced | The same poll | The sweep shows a working session whose screen stood still for 3 s: it is read once |
| The folder trust menu | The same poll | Read while starting only, until the first hook, at most 60 s |
| Session idle or stalled too long | (card #3) | One date per record in the clock |
| Operator's choices, allow-list | Files read every 2 and 5 s | One file watch on the node's home, with a sweep every 60 s |
| A watched terminal's output | `stat` every 50 ms | A file watch, joined for 50 ms or 4 KB; nothing when nobody watches |

**The sweep** is one `list-panes -a` every 5 s while there are sessions. At 3.4
ms it costs 0.07% of a core, the same for 1 session and for 24. With 20 working
sessions, today's polls cost 13%.

**When tmux does not answer.** All questions to it go through one lane: what is
typed goes before what is read, and a sweep still waiting is not asked again. A
question gives up after 10 s. From then on reads fail at once and the lane
tries one question every 5 s until tmux answers; health says `tmux` is stuck
meanwhile. No session is called lost because tmux was silent: today an unanswered
question ends it.

If the lane ever costs too much, one client in control mode answers the same
questions about 30 times cheaper. It is not used now: it adds a protocol to
parse and a process that can itself hang.

## The main thread

- **Transcripts** are read from the end, or from the last offset, in pieces of
  64 KB and at most 256 KB a turn of the loop (under 2 ms of parsing). Today
  `session.read` reads the whole file.
- **A job that must read a whole large file** (a NanoBot over a history,
  hashing, compression) runs in one Bun worker. The worker starts with the
  first job, takes one at a time and ends after 60 idle seconds. Nothing in
  the node needs it yet, so it is built with the first job that does.
- **Synchronous calls** are allowed for a `stat`, a small file of the node's
  own and `/proc`. Never for a child process on a path that repeats; macOS
  reads its process table with an asynchronous `ps`.
- **Git** never runs on the way to a turn's first byte, and never in a project
  nobody asked about.

**The clock** (`clock.ts`) keeps dates in one ordered list and sets one timer,
for the nearest. Dates up to 250 ms apart are served together, so an idle node
wakes rarely. How late it wakes is the event loop's delay, measured for free.
Tests pass a clock of their own, which is how 24 hours pass in minutes.

## Output

- Text of a turn goes out at most every 50 ms, or at 4 KB (today 100 ms, with
  no size rule).
- A tool's output is cut to its head and tail; whole only when asked for.
- Offline, what waits for the cloud is bounded: 8 M characters, oldest dropped
  first (built). Reconnecting sends it in slices, so the batch does not hold
  the loop.

## The helpers

`hook` and `mcp-proxy` stay in the one binary, with an entry that loads only
what they need; the rest of the node is imported by the other commands. A test
fails when the lean entry starts to import the protocol package or zod.

Their alternatives were left aside. HTTP hooks and an HTTP MCP on loopback
would need no process, but send the session's token to a port another account
could take while the node is down. `curl` may not be installed.

## What the node says about itself

`node.health` gains an optional `runtime`: the node's memory, CPU, threads and
open files; the loop's delay (p99 and worst since the last report); sessions by
state; the queue by class; and `pressure`: `memory`, `tmux` or `disk`. Each
session's memory and CPU go in `sessionUse` (card #3). All come from one look
at the process table per report, every 60 s. `devpit-node status` and the local
page show the same numbers.

## The desktop app (card #9)

A separate process that the node never needs. With its window closed it keeps
no webview and no timer: the tray changes when the node says something changed.
The spike measures memory with the window open, minimized and closed, and CPU
at rest.

## Load tests

In a container with limited CPU and memory, with a fake CLI. Never on the
operator's computer itself, never with the real Claude Code. The fake CLI draws
a real prompt, streams text, calls tools, fires the real hooks, asks for
permission and writes a JSONL transcript, at a pace the scenario sets.

| Scenario | Passes when |
|---|---|
| 20 and 50 sessions open | Budgets hold at 20; at 50 the rest queues and nothing fails |
| 10 streams at once | Loop p99 under 50 ms; every answer arrives whole |
| tmux stuck (stopped with a signal) | The loop keeps turning; nothing is called lost; it recovers |
| Slow git | Turns start as fast as without it |
| Full disk | Running work goes on; new work is refused with the reason |
| Cloud offline, then back with a batch | Bounded memory; one scheduled batch is taken |
| `kill -9` on the node with sessions and turns | After the restart: sessions back, no turn's process left |
| Schedules all at once | Order by class; the operator's turn goes first |
| Idle sessions | Closed at their limit, with no process left |
| 24 simulated hours | Memory within its budget |

Each run writes memory, CPU, threads, open files and loop delay to
`docs/perf/`. CI runs a short one (5 sessions, 2 streams, under 2 minutes). It
fails on memory, process count and the number of commands started, which do not
depend on the machine; CPU and delay get a wide margin there, since CI machines
vary.

## Order of work

1. **With card #3:** the supervisor (records, limits, ending, `owned.json`), the
   clock, the sweep in place of the per-session poll, and the session's life on
   top of them.
2. **Card #10, the rest:** the lean entry, the queue and memory floor with their
   messages, the tmux lane, incremental transcripts, `runtime` in health, the
   load tests and their budgets in CI.
