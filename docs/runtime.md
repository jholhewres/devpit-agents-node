# The node's runtime

How the node keeps control of every process, timer and byte it handles, and
what that may cost. Written before the code (board card #10): a change to the
runtime starts here. What is already built is marked; the rest is the design.

## Budgets

| What | Budget | Today |
|---|---|---|
| Node idle, memory (RSS) | 80 MB | 63 MB; 65 MB in use on a desktop |
| Node idle, CPU | 0.5% of a core | 0.13% |
| One open session, beside its CLI: memory | 5 MB | 4 MB, its `mcp-proxy` (11 MB before the lean entry) |
| One open session at its prompt: CPU | none that can be measured | none: the sweep asks once for all (0.3% of a core each before it) |
| 20 sessions, 10 schedules, 5 NanoBots: node process | 200 MB, 10% of a core | 76 MB at most, 1.6% |
| One hook call, all its CPU | 10 ms | 9 ms (50 ms before the lean entry) |
| Event loop delay, p99, under that load | 50 ms | 3 ms |
| Memory after 24 simulated hours | at most 5% over what it settled at (hours 5 to 8) | 4.4% (75.6, then 78.9 MB) |

The hook line is new. Hooks run as processes of the CLI, so the node's own
10% would never show them, yet 20 sessions with one tool call every 5 seconds
make 8 of them a second: 40% of a core at today's 50 ms, 8% at 10 ms. The load
test reports the node, its helpers (hooks, proxies) and tmux on separate lines.
A budget the load test shows to be wrong is changed here, with its measurement.
The one for 24 hours was held against the first hour: the heap still settles
then (72 MB, and 79 from the twelfth hour on, where it stays), so it would say
"leak" of a node that has none.

The last full run is in [perf/2026-12-12.md](perf/2026-12-12.md).

### What single operations cost

Measured on 2026-12-11 in a container with 1 CPU and 1 GB (Ubuntu 24.04, tmux
3.4, Bun 1.4.5). CPU time counts the child process, not the tmux server.

| Operation | CPU |
|---|---|
| Starting `/bin/true` | 0.9 ms |
| `tmux display-message`, one pane (as `list-panes` for one) | 2.9 ms |
| `tmux capture-pane`, one pane | 3.6 ms |
| `tmux list-panes -a`, 20 panes at once | 3.4 ms |
| The same question to a tmux client kept open (control mode), in the node | 0.1 ms |
| Reading the table of 843 processes from `/proc` | 4.4 ms |
| Parsing 10 MB of JSON lines on the main thread | 67 ms |

| Our own small process | Start, CPU | Kept open, private memory |
|---|---|---|
| An empty Bun binary | 3 ms | 1.8 MB |
| `devpit-node hook` / `mcp-proxy`, loading the whole node | 50 ms | 11 MB |
| The same with a lean entry, the rest of the node loaded on demand (built) | 9 ms | 2.0 MB |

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
| `id`, `kind` | `session`, `turn` or `extraction` (a NanoBot's) |
| `owner` | The agent, and the task or session it works for |
| `priority` | See below |
| `state` | `queued`, `starting`, `running`, `ending`, `ended` |
| `root` | pid and start time: together they name one process until the computer restarts |
| `since`, `activeAt` | When it came into its state; when it last did anything |
| `use` | Memory and CPU of the root and all under it, as last measured |

Features ask it for a slot, start through it and end through it. They keep
their own logic (what a prompt is, when a turn is over) and no process
handling. Short commands (`tmux`, `git`, `--version`) are not records: they go
through `exec`, which has a timeout and an output limit (built). Reading
repositories, the only thing that could start many, runs at most 8 at once
(built). tmux has a lane of its own, below.

The node starts no memory process: the cloud keeps the agents' memory (0.3.4).

### Who may be ended, and how

| Kind | Started as | Ended by |
|---|---|---|
| Session | A pane on the node's tmux server; outlives the node on purpose | `/exit` when idle, then SIGTERM, then SIGKILL, to its tree |
| Turn, extraction | A process group of its own | SIGTERM to the group and all descendants, SIGKILL after 5 s |

A session's tree is the pane's process, all descendants, and what shares its
terminal session, looked at before anything is asked to stop: a process whose
parent ended is only found by having been seen.

**What left the tree** by then, with a session of its own and no parent in it,
may be a daemon the operator started (a tmux server, a gpg agent) or something
an agent detached; the node cannot tell. It carries the session's folder
(`DEVPIT_SESSION_DIR`) in its environment, so on Linux the node finds it, and
why the session ends decides:

- closed as done, idle or by the operator: it is left running, and the log and
  `devpit-node status` name it;
- ended because the node no longer allows it (folder taken off the allow-list,
  ceiling lowered, another account, unpaired): it is ended too.

macOS shows no other process's environment, so there only what was seen in the
tree is known. Nor is one found that cleared its environment: this ends what
was left behind, and is no wall against a program that hides.

**Whom a signal reaches.** A pid is never signalled on its number alone: its
start time must match. A group outlives its leader, and the system gives no new
process a pid that is still some group's id. So the group is the node's while
its leader matches or is gone, and not when another process has the leader's
pid. Who is in it is looked up before the first signal and again before
SIGKILL. The node never signals itself or pid 1.

### After a crash

`kill -9` on the node leaves tmux and its sessions, and the CLIs of turns.

- **Sessions** are taken back from tmux at the next start (built).
- **Turns and extractions** are ended (built)
  at the next start, since nobody reads their output any more. The supervisor writes each group's pid and start
  time to `run/owned.json` (0600) before the CLI gets its input, with the id of
  this boot: after a restart of the computer the file says nothing.
- **Between the start of a CLI and that write** there is a moment. For it, the
  CLI's own arguments are enough: it is started with a config file in this
  node's home (`--mcp-config <home>/run/agents/…`), as no other program is. On
  Linux, start looks once for one that leads its own group, before any turn
  runs; what it started is in the group, and nothing inherits arguments. The
  home is in the path, so the dev node never ends production's turns. macOS has
  the file only.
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

The computer sets a ceiling for each limit. The web may choose less (`limits`,
which gains `maxExtractions`, 1 to 8) and never more: the lower of the two
applies. Only the node raises a ceiling, with `devpit-node config set`, as with
permissions: a cloud that was broken into cannot make this computer run 64 CLIs.

| Limit | Ceiling, and the default | 2 cores, 2 GB | 12 cores, 32 GB |
|---|---|---|---|
| Sessions | the lower of 2 per core and 1 per 600 MB past the first 2 GB; 2 to 24 | 2 | 24 |
| Turns | the lower of 1 per core and 1 per 2 GB; 1 to 8 | 1 | 8 |
| Extractions | 1 per 4 cores; 1 to 3 | 1 | 3 |

**Memory floor.** Nothing new starts while available memory is under 10% of
the total, held between 512 MB and 2 GB. Available is the lower of the
system's and the cgroup's, so a container's limit counts. A CLI takes its
memory some seconds after it starts, so each start holds back 400 MB for its
first minute. Starting goes on again at 25% over the floor. The node never
ends something that runs to make room for memory. For a place it ends one thing:
the compaction of an agent at rest, when the operator's message finds none.

**Busy processor.** It holds nothing back: the one-minute load is only told in
the log. Up to 0.8.8 a load over 2 per core held back all but what the operator
asked for.

**Order.** What does not fit waits, in this order, first come first served
within each:

1. `operator`: something the operator asked for; after it, what a person of
   their team did
2. `agent`: a report, a peer's message, an agent's session
3. `schedule`
4. `background`: NanoBots

- An operator's message that stopped a compaction at rest goes before all of
  these, and is never refused for a full queue: the place that makes is its own.
- The last turn slot is the operator's alone when there are 2 or more, and the
  last session slot when there are 4 or more. Agents that write to each other
  and the people of a team can fill the rest, not that one. Below that, the operator goes first in the
  queue.
- What has waited 5 minutes moves up one class in the order, never into
  `operator`. The kept slot goes by the class it came with.
- The queue holds 100 entries and 8 M characters, 20 of the entries kept for
  the operator. Past that the newest of the lowest class is refused with
  `limit`, as every start past a limit is today; for the size, of the large
  ones, but never one of a higher class than what came last, nor the
  operator's while the others' largest would make the room. A session or a
  NanoBot that waited an hour is refused too.
- A turn that waits gives way to the operator's for the same agent: it ends with
  `limit`, and the cloud sends it again.
- Nothing is settled while it waits: allow-list, scope, permission ceiling and
  MCP approvals are checked when an entry leaves the queue, as if it had just
  arrived.
- A lost connection drops queued turns without a word: the cloud puts them back
  in its own queue and sends them again under the same id. Running ones go on
  where both sides know `turn.keep` (docs/protocol.md), and end where not. Queued sessions stay, and so do NanoBots: a run belongs to no
  connection, and the cloud asks for it again on the next.
- No NanoBot starts while turns have every place. At most 20 wait; the cloud is
  told of their end alone, never that they wait.
- What is cancelled while it waits ends like a running one: `turn.done` with
  `cancelled`, or `session.ended`.
- The clock is the cloud's. The node queues what it was sent and schedules
  nothing itself; on reconnecting it takes one batch of scheduled turns.

**On the wire** (since 1.2, agreed with the cloud):

- `priority` on `turn.start` and `session.start`. The node reads a turn's class
  from its `input.source`, where a delegated turn (source `operator`, from an
  agent) is `agent`; `priority` may only lower it, and a difference is logged.
  A session has no source, so its `priority` is taken as sent, `agent` when
  absent.
- `queued: {reason: "limit" | "memory" | "load", ahead}` (`load` only from nodes
  up to 0.8.8) on `session.state`, and one
  `queued` turn event per wait. Nothing else is sent about a turn until it
  starts: the cloud counts its clocks from the first other event.
- The cloud says it knows all this with `queue` in `welcome.capabilities`.
  Without it, a start past a limit is refused with `limit`, as today.

**A full disk** holds nothing back, it refuses (built): with under 200 MB free
where the node keeps its files, what asks to start and what waits end with
`disk_full`. What runs goes on, with that room left for its files.

## Events instead of polls

| What | Today | Design |
|---|---|---|
| A pane ended | `tmux list-panes` per session, every second | The pane's shell leaves a file in one watched folder. It is a hint: tmux is asked, and only its answer ends a session. The sweep is the safety net |
| A permission prompt | `capture-pane` per working session, every second | The hook says so and the screen is read then; again each second for a minute, as it may be answered at the terminal, and after that when the sweep shows it changed |
| A prompt no hook announced | The same poll | The sweep shows a working session whose screen stood still for 3 s: it is read once. One that never stands still is read every 30 s |
| The folder trust menu | The same poll | Read while starting only, at most 60 s |
| A session idle too long | (card #3) | The sweep compares its date; tmux is asked more only once it is past |
| A turn that went quiet | (card #3) | One date per turn in the clock |
| Allow-list, permission ceiling | A `stat` every 2 s; a read every second | A file watch, and a `stat` of both every 2 s: a revocation always arrives |
| Choices only shown on the web | 8 files read every 5 s | The file watch, and a read every 60 s (built) |
| Typing and Assistant answers allowed | Read on every use | The same: never from memory |
| A watched terminal's output | `stat` every 50 ms | A file watch: the first change at once, then every 50 ms at most, and a `stat` a second; nothing when nobody watches (built) |

**The sweep** is one `list-panes -a` every 5 s while there are sessions. At 3.4
ms it costs 0.07% of a core, the same for 1 session and for 24. With 20 working
sessions, today's polls cost 13%.

**When tmux does not answer (built).** All questions to it go through one lane, in this
order: ending a session, typing, the node's own reads, then reads for the cloud.
A sweep still waiting is not asked again. A question gives up after 10 s. From then
on every question fails at once, and one asked 5 s later is tried, until tmux
answers; the status says `tmux` in `pressure` meanwhile. No session is called lost
because tmux was silent. A message it did not take is typed once it answers.
One it may still type (a stopped tmux runs what a dead client asked, measured
on 3.4) is not typed again: the session shows as waiting, and says why.

If the lane ever costs too much, one client in control mode answers the same
questions about 30 times cheaper. It is not used now: it adds a protocol to
parse and a process that can itself hang.

## The main thread

- **Transcripts** are read from the end in pieces of 64 KB, and only as far back
  as the replies asked for, 32 MB at most (built). Nothing follows one as it
  grows, so no offset is kept.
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
wakes rarely. How late it wakes is the event loop's delay, measured for free;
while work runs it wakes every 250 ms, so that there is enough to measure.
Tests pass a clock of their own, which is how 24 hours pass in minutes.

## Output

- Text of a turn goes out every 100 ms at most (built), not 50: the cloud writes
  each piece down before the next, and 10 turns at 50 ms would send it 200 a
  second.
- A tool's output is cut to its head and tail; whole only when asked for.
- Offline, what waits for the cloud is bounded: 8 M characters, oldest dropped
  first (built).
- The node sends 32 messages at once at most, then pauses until 100 ms have
  passed (built). Whole, a backlog of 200 had the cloud drop the connection: it
  takes 64 waiting. Measured against its own server, 1000 go through in 3.2 s.

## The helpers

`hook` and `mcp-proxy` stay in the one binary, with an entry (`main.ts`) that
loads only what they need; the rest of the node is imported by the other
commands (`cli.ts`). `lean.test.ts` names the files the entry may load, and
fails when it reaches another, the protocol package or zod (built).

Their alternatives were left aside. HTTP hooks and an HTTP MCP on loopback
would need no process, but send the session's token to a port another account
could take while the node is down. `curl` may not be installed.

## What the node says about itself

One look every 60 s (built): the node's memory, CPU, threads and open files; the
loop's delay (p99 and worst since the last look); sessions by state; the queue by
class; and `pressure`: `memory`, `tmux` or `disk`. `devpit-node status` and
the local page show them from the state file, which is written again only when
they would read differently. The cloud is not told: it never used them.

## The desktop app (card #9)

A separate process that the node never needs. With its window closed it keeps
no webview and no timer: the tray changes when the node says something changed.
The spike measures memory with the window open, minimized and closed, and CPU
at rest.

## What a turn took

When a turn or a NanoBot's run ends, the node's log has one `measured` line: the
wait in the queue (`queueMs`), what the node prepares (`prepareMs`), the CLI up to
its `init` (`openMs`), from there to its first text (`firstTextMs`), all of it
(`totalMs`), and the tokens read, read from the cache, put in it and written.
`contextFirst` and `contextLast` are what the model was given at its first and last
call. Numbers, ids and the kind of agent: never a text, a path or a name.

## Load tests

Built, in `apps/daemon/test/load`: `DEVPIT_TEST_LOAD=all bun test
apps/daemon/test/load/load.test.ts`, or the names of some.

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
| Cloud offline, then back | Bounded memory; what waited goes out in slices and the connection holds. One scheduled batch is taken: tested with card #5, which brings it |
| `kill -9` on the node with sessions and turns | After the restart: sessions back, no turn's process left; a message cut before its Enter is told, never sent by itself |
| `kill -9` on the node in the middle of an attack | After the restart: no process, container or copy of the project left; with no Docker to ask, once it answers |
| The cloud says `revoked` | All work ends and none starts, also after a restart; conversations and files stay |
| Schedules all at once, and agents writing to each other without end | Order by class; the operator's turn still starts at once |
| Idle sessions | Closed at their limit, with no process left |
| 24 simulated hours | Memory within its budget |

`DEVPIT_LOAD_REPORT=<file>` writes memory, CPU, threads, open files and loop
delay as a page for `docs/perf/`. CI runs a short one, `ci` (5 sessions, 2
streams, under 2 minutes). It fails on memory, process count and the number of
commands started, which do not depend on the machine; CPU and delay get a wide
margin there, since CI machines vary.

## Order of work

1. **With card #3 (built):** the supervisor (records, limits, ending,
   `owned.json`), the clock, the sweep in place of the per-session poll, and the
   session's life on top of them.
2. **Card #10, the rest:** the lean entry, the queue and memory floor with their
   messages, the tmux lane, incremental transcripts, `runtime` in health, the
   load tests and their budgets in CI.
