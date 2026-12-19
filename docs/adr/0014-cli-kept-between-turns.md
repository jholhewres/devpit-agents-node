# ADR-0014: The CLI of an agent may stay open between its turns

Status: Proposed (2026-12-19). Off until a measurement shows a clear gain.

## Context
Each turn starts a CLI, which loads, connects to its servers and reads its
conversation again. Keeping it open saves that, and costs memory (135 to 376 MB
for each, docs/runtime.md) and the simplest guarantee there is: that nothing of
a turn outlives it. This says how that guarantee is kept by other means.

## Decision

### What is kept
- The CLI of an Assistant's, a technical or a normal agent's turn that ended
  `ok`. One per agent. NanoBots and summaries stay disposable.
- Not kept: a turn that was cancelled, timed out, stalled, failed, was stopped by
  the node or lost its connection; a status check; a turn with stdio servers or
  with the CLI's own servers, as those are programs that would run on between turns.

### Life of a process
`starting` → `busy` (a turn) → `idle` → `busy` … → `ending`.

1. The turn ends on the CLI's `result`, no longer on its exit. `turn.done` goes
   out as today, after the turn's access is revoked.
2. The process goes idle. It holds no turn slot, and is written down in
   `owned.json` still, so a node that dies leaves none behind.
3. The next turn of the agent takes it when its **key** is the same. If not, it
   is ended, all of its group gone, before a new one starts and resumes the
   conversation: two CLIs never hold one conversation.

### When it is replaced
The key is a digest of all that a process is started with: the CLI's path and
version, its arguments, its environment, config dir and profile, the model, the
system prompt, the servers with their settings and resolved secrets, the devpit
tools offered, and the agent's type, scope, project, company and workspace. It
is compared, never listed field by field, so something added to the command line
later counts by itself. The conversation's id must also be the one it holds.

### When it ends
| Reason | When |
|---|---|
| Idle | 5 minutes without a turn |
| Count | More than 2 idle, or as many as there are turn slots if fewer: the longest idle goes |
| Memory or load | Any shortage the supervisor sees: all idle ones go. Looked at every 5 s while one is idle |
| A place is needed | Before any work waits for memory, idle ones go |
| Age | 50 turns or 2 hours, so what a CLI leaks does not build up |
| The connection drops, the node is unpaired, stops, or keeping is turned off | At once |
| The process says or does anything while idle | At once |

An agent archived in the web sends no message to the node today. Its process
ends by the idle limit; one archived through `agent_archive` on this node ends
at once. A message that says it at once would be an addition to the protocol.

### Access
- The CLI reads its devpit token once, when it starts, so the token cannot
  change with each turn. It becomes the name of a **process**, with no rights of
  its own. A turn opens a **lease** on it: the identity, the connections and
  their tokens. The end of the turn closes the lease before `turn.done`.
- With no lease every request is refused, as with a revoked token.
- A call belongs to the lease it came in under. If that has closed when the
  answer comes, the call is refused, and it is never done under the next.
- The MCP config, which holds resolved secrets, is deleted from disk as soon as
  the CLI said it connected, not when the process ends.
- A process serves one agent, so what one agent read never reaches another.
- Between turns the node marks what the conversation read from outside as it
  does now, from the same conversation.

### A message is neither lost nor repeated
- `RanTurns` is written before the message is given, as today.
- The process is found dead before the message is written to it: a new one
  resumes and is given the message. This is the only retry.
- It dies or goes quiet after that: the turn fails as today and never runs again
  by itself. The next turn starts a new process.
- A turn is cancelled: the process is ended. What the CLI does with an answer
  that was interrupted is not relied on.

### Turning it off
`devpit-node config set keep-cli off|on`, off by default, read at each turn. Off
ends the idle ones and goes back to one process for each turn. The web cannot
turn it on.

## What has to be true first
Checked against the real CLI when a measurement window opens, before the code
that relies on it is turned on:

1. A second message on stdin gives a second `init` and a `result` of its own,
   with that turn's tokens alone.
2. Nothing is sent to the model while it is idle.
3. The HTTP servers answer in the second turn without connecting again, or
   connect again by themselves.

The gain is measured with both ways interleaved in one window. It is on by
default only if the second turn's time to its first text falls clearly, and the
input tokens do not rise.
