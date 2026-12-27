# MVP

The smallest devpit Agents the operator can use every day for real work, on
one Linux computer, with Claude Code. Everything else waits.

## In

1. **Sign in** at agents.devpit.app with a devpit.app account (ADR-0007).
2. **Pair a node:** install `devpit-node`, `devpit-node pair` with a code
   approved in the web, runs as a user service, reconnects, shows online.
   Detects `claude` (version, logged in yes/no) and tmux. Relay mode only.
3. **Folders open by themselves:** sessions open in the common folders of the
   person's home, in any folder, or only in those they list on the node (its
   local page or `devpit-node folders free|only`), shown read-only in the web. Only the node can
   change it (ADR-0003 holds without passkeys yet).
4. **Main assistant:** created at onboarding; chat in the web with streamed
   turns run by the operator's `claude` on the node.
5. **Agents:** the assistant (and the web) create `normal` and `technical`
   agents with a name and a prompt.
6. **Sessions:** a technical agent opens tmux sessions in allowed folders,
   reads their screen, messages them, stops them. The web shows each session
   live (xterm.js) and lets the operator type into it once typing is turned
   on at the node (`devpit-node terminal input allow`, ADR-0003 amendment);
   until then the node answers `terminal_input_off` and the web shows the
   terminal watch-only.
7. **Reporting chain** enforced (ADR-0005): session → agent → assistant →
   the chat the request came from.
8. **devpit Agents MCP** mandatory in every process, tools by category
   (ADR-0006, ADR-0009). **MCP profiles** at account and agent level, secrets
   by name resolved on the node.
9. **Memory** (ADR-0008, superseded): `memory_*` tools, operator/agent/project/
   task scopes, context per turn. Since 0.3.4 the cloud keeps it all.
10. **Deploy** of agents.devpit.app for the operator only, after his ok.

## Out (after the MVP)

Codex; passkeys and signed approvals; memory in the cloud (done in 0.3.4, in
place of a sync); optional features and the devflow feature; more than one account
being exposed; Tailscale direct mode; signed binaries and auto-update; macOS
and WSL packaging; billing; mobile and desktop apps; channels other than the
web chat.

## Done when

The operator signs in, pairs this computer, asks the main assistant in the web
for a change in a real repository, a technical agent opens a session that does
it, the session reports, the agent reports up, and the assistant answers in
the same chat; the operator watched the session live, and the assistant later
remembers a preference he stated.

The roadmap's M0–M3 items cover the MVP with the cuts above.
