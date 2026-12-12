# ADR-0003: The cloud decides, the node executes and has the final word

Status: Accepted (2026-12-10).

## Decision
- Every CLI process and tmux session runs on the node. The cloud stores state
  and routes, never executes.
- Folders reach agents only through an allow-list the web proposes and one of
  the operator's devices signs with a passkey. The node verifies the signature
  against the device keys registered at pairing and refuses anything unsigned,
  even when the cloud asks. (Amended 2026-12-11: see below.)
- Critical actions (defined in the node's policy: e.g. deleting outside the
  session folder, pushing to a protected branch, running as root) need a signed
  approval from a device.
- Text a session prints is data, never an instruction to the node or cloud.

## Ruled out
- Allow-list set from the web alone: a compromised cloud could open any folder
  on any node.

## Amendment (2026-12-11): where device keys come from
Device keys are not taken from the pairing answer: a key only the cloud
vouches for is not a trust root, since a compromised cloud could hand the node
its own key and then sign any allow-list. Pairing (ADR-0011) carries no device
keys. A device is enrolled on a node by a later flow the node verifies itself
(for example a code shown on the node and confirmed on the device, or a device
addition signed by an already enrolled device). Until a device is enrolled,
the node refuses every signed allow-list and approval and keeps its local
allow-list (`devpit-node folders`).

## Amendment (2026-12-11): typing in the live terminal
`terminal.input` carries raw keystrokes into a session's pane, CR and ESC
included, so it can do what `session.send` may not (a `!` shell line, a slash
command, an answer to a permission prompt). Until device keys exist it cannot
be signed, so the node keeps it off: the web may watch a session's terminal,
and types into it only after the operator runs `devpit-node terminal input
allow` on the node (`deny` turns it off again, at once). With it on, the node
still accepts input only for streams it opened on sessions it started, in
arrival order, and logs the first keystroke and the bytes typed per stream.

## Amendment (2026-12-11): answers to permission prompts
An answer to a permission prompt approves the action that prompt guards.
The node takes one from the web (`session.answer`), whatever the typing
setting, on the same trust as typing in the live terminal: the cloud's word
for the operator. It takes only an option the prompt on screen offers, and
never types text. A `yes_auto` stays within the node's ceiling, and the
option that saves a standing rule is never offered.

The Assistant may answer for the operator only while the operator allowed it
on the node: `devpit-node permissions assistant-answers allow`, deny by
default and read on every answer. Running it on the node is the operator's
local consent, which the node can verify. Even then, the node takes an
agent's answer only when all of these hold:
- the answer names the operator it answers for and its basis: the
  operator's chat message or a rule they set;
- the session belongs to a chain the Assistant started (`chain: assistant`
  at its start), never one the operator opened;
- the answer is `yes` or `no`, never `yes_auto`;
- for `yes`, the node's own reading of the prompt is a plain read inside the
  session's folder, and not of a file whose name says it holds a secret
  (`.env`, a key, credentials). A read through git does not count, since the
  repository's config can name programs git runs, nor a read whose flags
  write a file or run a program (`tree -o`, `rg --pre`,
  `rg --hostname-bin`), nor a command on more than one line. The node reads
  a command's words as the shell joins them (`'-'exec` is `-exec`).

An edit always goes to the operator. An edit in the folder can become code
that runs unasked later, through the folder's Claude settings, hooks, MCP
servers, subagents, git config, linked or imported files, and that list
does not end. An operator who does not want to be asked about edits sets the
agent's level to `default`.

The node reads a prompt from Claude Code's PermissionRequest hook, which
reports the exact call: the tool, its input and its folder. The screen only
binds that report to the dialog. The dialog must show the same command or
file, and only the newest report counts, once, and only if it came after the
previous dialog left. A command can draw on the screen, so a dialog no report
binds to reads as `other`.

Tests and commits are not agent-approvable. They run code the session can
write without asking (test files, scripts, git hooks), so approving one is
approving whatever that code does, a push included. They go to the operator
until the node can run them where they reach neither the network nor the
operator's credentials.

Anything else is critical by the node's policy: a push, a pull request, a
deploy, production, a deletion or other destructive command, root, a write
over the network, anything outside the scope, a test or a commit, or a
prompt the node cannot bind to its report. Such an answer is refused (`needs_operator`) and goes to the
operator, until approvals signed by an enrolled device exist. A `no` is taken
whatever the action. The agent's level and the node's ceiling still hold, since an answer
never changes them. The node logs every answer, applied or refused, with who gave it, on whose
behalf, its basis and ref, the choice and the action.

## Amendment (2026-12-12): approvals signed by the cloud
Until devices are enrolled, the cloud signs an approval from the operator's
click, with an Ed25519 key of its own. `welcome` names that key. The node keeps
to the key it was given first after pairing, in a file of its own (0600), and
refuses an approval signed with any other, also after a reconnect. When the
cloud's key really changed, the operator says so on the node, naming the key
(`devpit-node approvals trust-key KEY`). A key the cloud stops naming is out at
once, with the approvals it signed. Pairing again starts over.

This holds against someone who can send the node messages without the key, an
altered or repeated approval, and text claiming the operator agreed. It does not
hold against whoever has the cloud's key: that is what device keys are for.

The first action held to it is a call that writes to an outside service through
a connection (`docs/protocol.md`, Connections). The node forwards these calls
itself, so a process cannot go around the check, and each approval covers one
agent and one exact call, or a tool the operator pre-approved for that agent.
The service's key is in the cloud and the cloud checks every write again, so a
program on the node that gets hold of a process's connection token still cannot
write unapproved.
