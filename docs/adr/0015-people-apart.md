# ADR-0015: The people of a team's computer are kept apart by the system

Status: Accepted (2026-12-19). Refines ADR-0003 and ADR-0004.

## Context
In devpit Agents each person sees only their own. On the computer every process
ran as one account, so an agent that works for one person could read what
another's had said, from a file or a shell. A rule in a prompt or a hook does
not stop that.

## Decision
- Work that names a `personId` runs behind a barrier of the system, whole: the
  CLI, its tools, its shell, its hooks and its MCP servers. Without `personId`
  nothing changes.
- The barrier is bubblewrap, on Linux and in WSL 2. Inside there are the system's
  programs, the person's own folder, the project's folder, the team's login and
  the node's socket. The rest is not forbidden, it is not there: other people's
  folders, the owner's home, the node's files, others' processes, tmux, Docker
  and the account's service manager.
- Landlock alone was measured and is not enough: it keeps files, but a process
  still reached the account's service manager and Docker, and either leads out.
  It is used for one thing bubblewrap leaves open, sockets that have no file
  (Linux 6.12). On an older kernel there must be no such socket listening, as on
  a server without a desktop. Ubuntu Server starts two that do, `multipathd` and
  `iscsid`: on 22.04 they are named, and the owner decides whether they may stop.
- The node tries to cross the barrier on every start, and announces
  `people.apart` only when it could not. In doubt it does not. Work for a person
  is then refused, never run without it.
- What a person's processes can write is never trusted by the node: its record of
  a session is only read inside, and no link in their folder is followed.
- The project's folder is looked at again from inside, before the CLI starts: one
  put in its place by then stops it. A folder that holds the owner's home, the
  node's files or programs this computer runs is refused.
- A secret kept on this computer is never given to a person's work, as whoever runs
  it could read it: a profile that uses one is refused. Connections stay in the node.
- A person's CLI loads only the MCP servers the node gives it: the account's own, the
  project's `.mcp.json` and the operator's are left out.
- What the node answers by itself (a session's screen and replies) is told only to
  work of the same person, also when one agent works for several.
- A node that starts where the barrier no longer holds ends the sessions people
  left open. One whose team login is missing, or that was taken from the team,
  leaves them: the barrier around them is whole.
- A conversation goes on only for who began it.
- `person.left` ends their work and deletes their folder.

## The login
Claude Code replaces its login file when it renews it, so that file alone cannot
be shown: the folder around it must be writable. The owner's holds their
conversations. So the team has a login of its own, made once by the official
`claude auth login` in a folder with nothing else. The node never reads or copies
it, and no API key is used.

Keeping the login apart from the conversations rests on
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, which Claude Code's documentation does not
name. The node checks on each start that it still works. When it does not, the
computer stops announcing `people.apart`; it never uses the owner's login instead.
`people/login.ts` is the only place that knows where the login comes from.

Plan B, documented by Claude Code but not built: a token of `claude setup-token`,
given as `CLAUDE_CODE_OAUTH_TOKEN`. By its documentation it lasts a year, needs a
paid plan, is meant for CI and scripts, and cannot fetch claude.ai connectors or
open Remote Control; that page rules out no interactive session, which would have to
be tried. It costs more: Claude Code prints the token and saves it nowhere, so the
node would have to keep a secret that ADR-0004 keeps out of its hands, hand it to
each process in its environment, and have the owner renew it every year.

## What it does not do
- The login is one: whoever uses the computer through the team can copy it, or put
  another in its place, and the others' work then runs with that account. What a
  person signs in to by hand from their shell (an MCP server of their own) is kept
  beside it, so it is shared too.
- The project's folder is shared. Code one person leaves there can read another's
  conversations when that other's agent runs it.
- A process keeps the account's own rights: what this account may read in `/etc` and
  `/usr` a person may too. Of `/opt` only what the PATH and `/usr/local/bin` lead to
  is shown.
- Before Linux 6.12, a person who listens on a socket that has no file stops new work
  for everyone until it ends. Nothing runs less apart for it.
- An older bubblewrap (before 0.8.0, as in Ubuntu 22.04) cannot keep a process from
  making a view of its own inside; it shows no more than the one it is in.
- The owner's account still sees everything: it is their computer.
- NanoBots and Specialists carry no person and run as before.
- The network is the computer's: what listens on 127.0.0.1 without asking who
  calls can be reached.

The first two are told before the owner turns it on.

## Ruled out
- An account of the system per person: an administrator's step for each, and no
  login of the CLI in them.
- macOS for now: Seatbelt would do, but the login in the Keychain is not proven to
  work from another config dir.
- Windows itself: nothing there holds a whole process without breaking the CLI.
