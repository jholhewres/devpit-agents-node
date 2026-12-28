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

## Amendment (2026-12-19): what the operator approves in the chat
The operator chooses on the node how far the Assistant may approve for them:
`devpit-node permissions assistant-answers deny|reads|chat`, or the local page.
`deny` is the default. `reads` is what `allow` was, and what a node set to
`allow` stays at. The web shows the level and cannot change it.

With `chat`, an agent's `yes` also covers, one prompt at a time:
- a file read outside the session's folder, when it is a plain file in no
  hidden folder nor the system's, and its name does not say it holds a secret;
- an edit in the session's folder, outside its hidden folders and files
  (`.git`, `.claude`, `.mcp.json`) and outside macOS's `Library`, which would allow
  more than that edit;
- a test by its usual name with only files of the folder after it, a commit,
  `git add`, `mkdir`, `touch`, and plain commands that list names or show such
  files (no other git, and none of a repository that starts above the folder). This is a list of what may: a command the node does not know, or
  cannot read whole, goes to the operator. A line that joins several is covered
  when each of them is, or would not be asked about.

A push, a pull request, a deploy, production, a deletion and root stay the
operator's alone at every level. So does a prompt shown in part, held back, or
not bound to Claude Code's report, and a tool of a connection.

Such a `yes` must rest on a chat message of the operator's written after the
prompt showed. The cloud says how long ago it was written and how long ago it
was told of the prompt (`basis.agoMs`, `basis.askAgoMs`); the node compares the
two, and the first with its own clock. One message may answer several prompts that
showed before it: the node does not keep which it was used for. A file is looked at again just before
the answer goes in. A rule never covers these calls, and
the mode is never switched.

The risk, told where it is turned on: the node cannot see the chat. At this
level it takes the cloud's word that the operator said yes. An Assistant misled
by what it read could claim a message about something else; what it could then
approve is the list above. A test or a commit runs code the session may have
written, and an edit may become such code: the node judges what the call says,
not what that code does. This replaces, at this level only, "an edit always goes
to the operator" and "tests and commits are not agent-approvable" above.

## Amendment (2026-12-19): sessions the Assistant did not start
With `chat`, an agent may also answer in a session outside an Assistant chain, one
the operator or another agent opened. There every answer, a `no` and a plain read
included, rests on a chat message of the operator's written after the prompt showed,
checked as above. A rule never answers there, and `yes_auto` is never taken.
What a `yes` may cover is the same list: a push, a pull request, a deploy,
production, a deletion, root, a secret, a hidden folder, a connection's tool and a
prompt shown in part stay the operator's alone.

With `deny` and `reads` such a session is still the operator's alone, and nothing
changes in an Assistant chain. This replaces, with `chat` only, "never one the operator
opened" above. The risk is the one `chat` already has, now in more sessions: the node
takes the cloud's word for what the operator wrote. The text of the option says so.

## Amendment (2026-12-19): common folders open by themselves
Nobody should have to add a folder by hand, the product owner decided. So a node
with no list is automatic: a session opens in any common folder inside the home
of the account the node runs as. This replaces, for such a node, "folders reach
agents only through an allow-list".

**Who decides.** The person, on the node: automatic, or only the folders they list
(`devpit-node folders auto|only`, or the local page). The cloud is told which and
cannot change it, nor add a folder.

**What never opens by itself**, judged on the real path, so neither a link, a `..`
nor another spelling leads there:
- the home itself, and anything outside it, another account's home and the
  system's folders included;
- any folder under a hidden name, at any depth (`.ssh`, `.config`, `.claude`);
- where programs keep their data in the home: `Library` on a Mac, `AppData` and
  `scoop` on Windows, `snap` on Linux (a browser installed that way has its cookies there);
- the node's own folder and those of the Claude Code profiles it knows, and one that
  holds any of them.

A person may list one of these on the node, except the home, the disk and the
node's own, which no list takes. In automatic, what they list opens besides the
common folders.

**Where a session may open is not what it reads.** In automatic a session reads and
edits unasked in its own folder alone, at the levels that ask (`auto` and `full` do
not): not in the other common folders, nor in the ones its scope names, since nobody
chose them one by one. With a list, plain reads in
the listed folders of its scope go unasked, as before.

**A list already made stays**, an empty one too, so nothing a person took off comes
back with an update. A list file the node cannot read opens nothing. One that
is gone while the node runs opens nothing either. A node that starts with none is
automatic: whoever can delete the file could write it.
An older node reads the list alone, and opens less.

**The risk, accepted.** A compromised cloud may ask for a session in any common
folder of the person's, and read and change there what the session's level lets it;
before, only in those listed. At the default level that is every edit in the folder,
a script the person runs later included. It may also ask the node of the git branch and commits of those
folders (`repo.query`), and name up to five small `.md` or `.txt` files of one for a
NanoBot's mission, which reads them with no session; a file that holds a secret is
refused. The level and its ceiling, the approvals, and the folders
above still hold.

**What a project brings does not run by itself.** Listing a folder was the consent to
run its settings, hooks and MCP servers, and the node answered Claude Code's trust
question with it. A folder that opens by itself has no such consent, so they load only
where a person gave it, on this computer:
- the folder is listed;
- they trust it in Claude Code: the folder, or one above it in the same repository or,
  with no repository, below the home. The home marked as trusted opens no project;
- they said so to the node (`devpit-node config set trusted-folders.add`, or the local
  page). The cloud cannot.

Anywhere else the session opens all the same, with the person's own settings alone, and
says so in one line. Where a `.mcp.json` is in reach it loads no MCP server but the
node's: Claude Code 2.1.353 offers a project's servers even with
`--setting-sources user`, and cannot leave out only those. With `setting-sources user`
set by the person, or used by the node because their address holds a password, the same
holds in every folder, trusted or not.

**A side effect, accepted.** Claude Code asks its question there too (measured on
2.1.353), so the node answers yes, and Claude Code marks the folder as trusted. The node
writes down first that the answer was its own, and answers nothing when it cannot: that
mark never counts for it, in the folder or inside it. But Claude Code, opened there later
by the person, no longer asks, and runs what the project brings. The session's line says
so. The mark is not taken back, as Claude Code writes that file at the same time.

The node writes down its answer in listed and trusted folders too, so taking a folder
off takes its trust with it. In a folder inside a repository the question is about the
repository, which Claude Code then marks: the node writes that one down as well, and the
session says that all of it is trusted there now, for a listed folder too. What it
cannot tell: in a folder taken off the list before 0.3.17, and in the rest of a
repository that has a folder listed before it, the node had answered without a note, so
that mark reads as the person's; so do all its marks once `trusted-folders.json` is
deleted, and those another node of the same account left. In a folder nobody trusts git
is told not to run what a repository names most simply for `git status` and `git log`:
its watcher, the program that checks signatures, a bare repository planted in it, the
hook of an index it refreshes and, where it may have others, its content filters. A file
such a filter changes, as one that encrypts, is refused by `git add`, never kept as it
is. Until the person trusts the folder and the session opens again, `git status`, `git
diff` and a checkout that meet such a file fail too. The hooks of a commit still run
when the session commits: one may be what keeps a secret out. Not closed, and a program
of the repository's may run there: a submodule that asks to be looked into, with a
filter of its own, an extension of Git LFS, and a filter whose name is not UTF-8. When
git does not tell all the repository's settings, no session opens there, and the person
is told to look at its `.git/config`. None of them keeps a file unencrypted, as those filters are
left as they are. Git LFS's is one: the node changes nothing of it, so it does what it
does in the person's own terminal. That was tested with a stand-in for `git-lfs`, not
with the program itself.

On Windows (0.3.19) a session opens only where the folder's git files name places on the
drives of this computer. Elsewhere it is refused, and the person is told which file to
look at. The address of a remote or of a submodule may be anywhere.

Measured on 2.1.353, opened with `--setting-sources user --strict-mcp-config` and
answered yes: the person's own hook ran; the project's hook, its MCP server and its
git program did not. Whether its `CLAUDE.md` is read was not settled: it is text, and
the session's line says only that it may not be.

## Amendment (2026-12-20): fewer prompts, with no more access
A task that only reads asked about nearly every command, as a loop or a variable cannot
be judged by its words. So a session may be opened as one that only reads
(`session.start.readOnly`), and there the system holds each command, not a reading of it.

**Read-only sessions.** Its edits are refused, and Claude Code runs its commands in a
shell that first closes itself in, with Landlock and a system call filter:
- it reads the session's folder and those open to it, but no file of a secret's name,
  nor what a link of such a name leads to, nor git settings that hold a login; its search
  tool is refused a whole folder, and its other tools a secret's name and such settings;
- it writes in a temporary folder of the session's alone, and makes no link there;
- it reaches no network, local socket or other process, and gets none of the node's
  variables;
- it runs the system's programs only: those in the person's home are closed too.

It only takes access away. The cloud may ask for it; folders, scope, level and ceiling hold
as ever, and the session runs at `ask` at most, whatever mode its CLI is switched to. What
is not a command of its shell (another MCP server, the web, a tool the node does not know)
still asks.

**Never unasked without it.** It takes Linux 6.12 or later, WSL 2 included, on x64 or arm64.
The node opens the shell once as the session opens, and only where that try was held in does
the session say `enforced`. Elsewhere, and for the people of a team, it says `unavailable`
and asks about each command. Each command also checks that it is in that shell, and goes
there or nowhere.

**Other folders.** The session asks for those it needs together, in one prompt that names
them. Only the operator answers it, and a yes opens them to that session, until it ends. The
node opens none outside the scope, none this computer never opens, and none without Claude
Code's own report of that prompt. Files of a secret's name stay closed in them. Other hidden
files and folders of an opened folder are read, as in the session's own.

**Lookups in other MCP servers.** The operator may list, on the node, tools that run unasked,
by their whole names. The list is empty until then, and neither the cloud nor a session
changes it. A tool whose name says that it changes something is never taken, nor one of a
server that the folder, its plugins or its agents, or the cloud, may have brought. The risk: the node goes by the name and the
operator's word, and what is asked of such a server leaves the computer.

The Assistant's turns run the same listed tools, and no other of those servers: a turn has nobody
to ask. One it was refused is offered on the computer's page as those of a session are.

**Calls made at once.** Claude Code reports them all before the first prompt, so "only the
newest report counts" left their prompts with no call to show. A prompt is now told with
the one waiting report it shows whole, when it could be no other's; the operator alone
answers it. With no such report it is sent with what its screen shows and why, and no agent
or rule approves it.

**Temporary files.** Each session has its own folder for them, read unasked by it alone.

Not closed:
- A command may use the processor and memory, and fill its temporary folder.
- It sees that a path is there, its size and its times, wherever it is.
- It reads what the repository's history holds, a secret committed there included. Plainly
  asking git for such a file is refused, as a help and no more.
- What a secret's link leads to is closed to commands where the link was found in the time
  there is to look, and not to the read tool, which goes by the name it is given.
- An agent of a plugin that is defined to work in a copy of the repository makes that copy.
- A file is judged by its name as the command starts: one made later in an open folder is
  read, and so is what the system's own folders, `/usr` and `/opt`, let this user read.

## Amendment (2026-12-21): paths of folders outside the allow-list
The node finds the project folders the operator uses in Claude Code and Codex, so that
the web may suggest them. Those the allow-list opens are told. A folder outside it says
something of the operator's work that nothing here needs, so the cloud is told how many
there are and no path. The operator may let the paths go too, with `devpit-node folders
suggest allow` on the node (`deny` takes it back, at once). It is off by default, read
on every answer, and refused inside a session; the cloud and the web cannot turn it on.
Neither way does a suggestion open a folder: the allow-list grows only by the operator's
hand.

## Amendment (2026-12-22): forms of MCP servers
An MCP server may ask the person in a session to confirm something (elicitation).
Claude Code tells the node through its `Elicitation` hook, which answers nothing:
the form shows in the terminal, and whoever is there can answer it. The node tells
the cloud the server's name, its whole text and its options, and takes the answer
(`session.form`) on the same trust as a permission prompt's, with these limits:

- Only the operator answers. No agent, rule or pre-approval does.
- Only a form with no field, or with one yes or no. Any other is for the terminal.
- The node acts on the form the hook told, matched by server, text and field. It
  presses one key at a time, reads the screen after each, and presses Enter only
  with the right button selected. When it cannot read that, it does not answer.

## Amendment (2026-12-23): tools a mission uses by their exact names
A NanoBot's mission may read with the operator's own MCP servers, and those run with the
operator's login. The node took only tools named as reads. A name such as `board_list` says
neither that it reads nor that it writes, so nobody could let a mission use it. Now the
operator can, by its exact name, with a click on the web that the cloud signs.

- **Two consents.** The signed click, and the computer's own `devpit-node mcp cli-servers
  allow`. Neither is enough alone. The click also holds for the runs of a schedule.
- **One approval, one attempt.** The cloud signs a new one each time it hands the run out. It
  names the run, the NanoBot, the agent, the computer, the CLI profile and the tools, and has
  the digest of the order. The node compares each, computes the digest itself, and uses the
  approval up on disk. It has to arrive within five minutes, not to run within them.
- **An attempt runs once.** The order may name its attempt, which the digest covers. The node
  runs another attempt only once nothing of the one before runs, and says at the end which
  one it was and every call it began. Sent again with the approval it had, an attempt does not
  run twice: that approval is used up on disk. For every mission with a tool that is not named
  as a read, approved or of its agent's own servers, the node also keeps on disk which attempts
  began, and refuses them a second time, also with a new approval and after it started again.
- **What no approval opens.** A name that says it writes, does a second thing or reaches the
  open web, or a server's name that says so. The web is looked at before whether it is named as a read. A name that begins as a
  read and goes on with what may be a write is no read, but an approval opens it. Also never:
  a whole server; a pattern; the connectors of a Claude account; the servers `devpit`, `run`
  and `composio*`; a tool the CLI did not bring.
- **How long it is good.** Five minutes by the cloud's clock. The node takes one from up to
  five minutes ahead of its own, for clocks that differ, so on a computer whose clock is that
  much behind it can be taken for about ten. Known and left so: it is still good only once.
- **What it does not hold against.** Whoever has the cloud's key, as for every approval here.
  A tool that writes behind a name that does not say so: the name is all the node knows. And
  a server whose address changed since the click: a fingerprint of it is left for later.

## Amendment (2026-12-27): every session is a whole one
The sessions that only read, of 2026-12-20, are gone, and so is the level `read-only`: a session
runs with all of Claude Code, at the level this computer allows. A level kept as `read-only`
is `ask` until its person chooses another; nothing is raised by itself.

**A new folder.** What a project brings (settings, hooks, MCP servers) loads in a folder the
person listed or trusted, as before. In one that only opened by itself, Claude Code now asks its
own question, as in a terminal, and only the person answers it: the node presses no key there, and
no agent's yes is taken. Measured on 2.1.358 in `manual`, `auto` and `bypassPermissions`: before
the answer no hook and no MCP server of the project ran, and each new server is asked about after.
Answered from the web, it is by typing in the live terminal, which this computer allows or not.
Where Claude Code would load it with no question (the node answered there before, a mark on the
home, its file cannot be read), nothing of the project's is loaded and the session says so, as
before; so it does always for the people of a team, who are never asked. A worktree goes with its
repository, a bare one too.

A project still picks no account and no address.

## Amendment (2026-12-27): any folder, when the person says so
The node has a third answer to where sessions open, besides the common folders and a list:
**free**, any folder of the computer. Only a person chooses it, on the node (its page, which asks
again before it, or `devpit-node folders free`); never the cloud, nor what runs in a session.
Nobody is moved to it by an update, and a new computer is asked with nothing chosen beforehand.

**What stays closed.** The disk itself, the home and what holds it, the node's own folder, any
folder of Claude Code's with an account in it, known here or not, and the places known to keep
keys and logins (`allowlist.ts`, `LOGINS`), judged on the real path. That list is of known names:
a key kept elsewhere is not found by it. The person may still list one of these places on the node,
as decided on 2026-12-19, except the disk, the home and the node's own: the page asks again and a
terminal warns (2026-12-28). This is about where a session opens. At `full` its commands run as the
person's account and read what that account reads, those places included; the page says so where
the level is chosen. Keeping them from it takes a session closed in by the system, which no
session is today.

**What the cloud is told.** `allowList.free`, new and optional. `allowList.mode` stays `auto` and
`folders` names the home and the folders at the top of the disk, which an older cloud understands. A free node kept by an older
version opens the common folders alone.

**One level.** The page sets one level, both the one sessions have and the most they may have. The
two stay apart in Advanced and in the terminal. The cloud may only choose less, as before.

## Amendment (2026-12-28): what the CLI has of its own, on by default, and what deletes

- **On in a new installation.** `devpit-node mcp cli-servers` is on once a computer is paired for
  the first time, shown as on before that, with its switch. An installation from before keeps what
  it had: off stays off, and the window asks once. The web still cannot turn it on.
- **Skills come with it.** An agent's turn on Claude Code reads the skills of its profile, and of the
  plugins turned on there, as text. Nothing in them runs, none gives a leave, and their text is not
  sent to the cloud. A repository's are left out, and so are those kept for the person. Who had the
  switch on from before is asked, and until they say so agents read none. They may also keep the
  servers without the skills, with a switch of its own. The window says which skills are left out
  and why; the reason goes to the agent too, never where a link leads.
- **A skill that is a link** is read where it leads, looked at again at each read: a folder of the
  person's alone, not one that agents work in, that keeps logins, or that holds more than a skill.
  Inside a skill no link is followed.
- **What deletes asks**, at `full` with free writes too, in turns and in sessions. A turn that
  the operator is not behind has nobody to ask: there it does not run, whatever the CLI's rules say. A server's
  `readOnlyHint` frees nothing. An absent `destructiveHint` is not taken for one, though the MCP
  specification reads it so: nearly every write would ask. So a tool that deletes and does not say
  it by name, mark or argument is not recognised. This is a guard against mistakes, not a wall.
