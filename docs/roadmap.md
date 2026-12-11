> Mirror of `devpit-agents/docs/roadmap.md`, the source of truth. N items are this repo's.

# Roadmap

Milestones for both repositories. `C` items are in `devpit-agents`, `N` items in
`devpit-agents-node`. A milestone starts when the previous one meets its "done when".
No dates: progress is measured by milestones.

## M0 — Foundations

| Id | Item |
|---|---|
| C0.1 | Bun workspace: `apps/server`, `apps/web`, `packages/db`. Biome, typecheck, `bun test`, GitHub Actions CI. |
| C0.2 | Postgres + Drizzle on the devpit.app database (ADR-0007): schema `agents` only (nodes, node_grants, node_tokens, agents, tasks, sessions, messages, events), FK to `public.accounts(id)`, RLS by `account_id`, migrations touching `agents` only. Local Postgres with devpit-app's migrations applied. |
| C0.3 | Sign-in with a devpit.app account (ADR-0007): Argon2id verify against `accounts`, a `sessions` row with the same token/fingerprint scheme, HttpOnly cookie; sign-up and reset link to devpit.app. |
| C0.4 | Web shell: layout, sign-in, empty home, theme, i18n (pt-BR and en from day one). |
| N0.1 | Bun workspace: `packages/protocol`, `packages/core`, `apps/daemon`. Biome, `bun test`, CI that compiles the binary for linux-x64/arm64 and darwin-x64/arm64. |
| N0.2 | `@devpit/protocol` v1 skeleton: envelope, `hello` / `welcome` / `refused` / `ping`, versioning, Zod schemas, contract tests. |

**Done when** a local cloud and a local node connect and exchange `hello` /
`welcome` with the shared types.

## M1 — Pairing and the node

| Id | Item |
|---|---|
| C1.1 | Pairing in the `device_grants` style: `agents.node_grants` (user code, hashed poll secret, browser approval) and `agents.node_tokens`; node registry, revoke. |
| C1.2 | Realtime hub: node connections, presence, request/response with timeouts, web fan-out. |
| C1.3 | Web onboarding "Pair your computer": install command with the code, wait for the node, node list and detail. |
| C1.4 | Node settings: versioned storage, editor in the web, sync both ways. |
| N1.1 | `install/node.sh`: detect platform, download, verify checksum, install binary, register service (systemd --user on Linux and WSL; launchd on macOS comes with macOS packaging, after the MVP). |
| N1.2 | `devpit-node pair <code>`: exchange for a node token, store it (0600), start the service. |
| N1.3 | Connection: outbound WebSocket, reconnect with backoff, send queue, heartbeat. |
| N1.4 | Detection: `claude`, `codex` (path, version, logged in yes/no, without reading credentials), tmux. |
| N1.5 | `devpit-node status | open | config | logs | doctor | uninstall` and the local status page on 127.0.0.1. |
| N1.6 | Settings sync: push local changes, apply cloud changes, ack with version. |

**Done when** the operator installs the node with one command, pairs it from
the web, sees it online with its CLIs, and a setting changed on one side shows
on the other.

## M2 — Agents

| Id | Item |
|---|---|
| C2.1 | Agents: types `assistant` / `normal` / `technical`, profile (name, prompt, CLI, model, node). Main assistant created at onboarding. |
| C2.2 | Turns: schedule, `turn.start`, store events, stream to the web, cancel and steer. |
| C2.3 | Web: chat per agent (streaming, markdown, tool calls folded), agents list, create and edit. |
| C2.4 | Tasks and channels core (ADR-0005 data model). |
| C2.5 | Tool backend for categories `assistant` and `normal`: agents CRUD, `delegate`, tasks, `reply`. |
| N2.1 | Claude driver for headless turns: stream-json in and out, resume, role prompt, MCP config. Confirm flags against the installed version. |
| N2.2 | devpit MCP on 127.0.0.1: per-process tokens, categories, local tools, forwarding to the cloud. |
| N2.3 | Agent homes `~/.devpit-node/agents/<id>/`, turn cancel and steer. |
| C2.6 | MCP profiles (ADR-0009): model, API, web editor, resolved view per agent; devpit Agents MCP reserved and locked. |
| C2.7 | Memory remote (ADR-0008): host the account's Anchored remote, memories page in the web (read, edit, forget). |
| N2.4 | MCP config per process: devpit Agents MCP always first, profiles merged, `${secret:NAME}` resolved from the node's store, `--strict-mcp-config`; refuse to start without the devpit Agents MCP. |
| N2.5 | Anchored sidecar: install, run and update it with its own data dir; `memory_*` tools with scope enforcement; context assembly per turn within a budget; sync to the account remote. |

**Done when** the operator chats with the main assistant in the web, asks it
to create a normal agent, and talks to that agent; the assistant remembers a
preference across conversations; and an MCP profile added in the web shows up
in the agent's next turn.

## M3 — Sessions and the reporting chain

| Id | Item |
|---|---|
| C3.1 | Allow-list: web proposes, device signs (WebAuthn assertion over the list), signed list stored and sent. |
| C3.2 | Sessions: model, API and the `technical` tool category. |
| C3.3 | Reporting chain enforcement: auto reports, `report_up` fallback, reply on origin channel. |
| C3.4 | Web: sessions panel, live terminal (xterm.js), type into a session, task timeline. |
| C3.5 | Message queue to sessions, delivered at idle. |
| C3.6 | Deploy agents.devpit.app for the operator only (invite-gated), with backup and rollback. |
| N3.1 | Allow-list verification and the node policy. |
| N3.2 | tmux: start, list, stop, screen, send; sessions named `dp-<id>`. |
| N3.3 | Interactive CLI launch with the session MCP config and the brief. |
| N3.4 | Idle detection (Claude Code `Stop` / `Notification` hooks plus the pane); queued messages typed at idle. |
| N3.5 | `session.ended` with the screen tail and exit state. |
| N3.6 | Pane stream for the web terminal. |
| N3.7 | Memory in sessions: Anchored capture hooks wired into Claude Code sessions; project-scope memories by folder; task report saved as a summary. |

**Done when** (dogfood) the operator asks the main assistant for a change in a
real repository, a technical agent opens a session, the session reports, the
agent reports up, and the assistant answers in the same chat, while the
operator could watch the terminal live.

## M4 — Many accounts and hardening

| Id | Item |
|---|---|
| C4.1 | RLS proven by tests, rate limits, audit log, device and node revocation, invites. |
| C4.2 | Security review and attack: isolation, relay, signatures, injection through session screens. |
| C4.3 | Terms review for running the operator's CLI (ADR-0004). |
| N4.1 | Codex driver: `codex app-server` for turns, interactive in tmux. |
| N4.2 | Signed approvals for critical actions. |
| C4.4 | Features (ADR-0010): manifests, switches per account, agent and project, state in the task timeline. |
| C4.5 | devflow feature: work item, stage and gate in the web; `report(done)` gated on devflow. |
| N4.3 | Feature wiring on the node: install and check requirements (`doctor`), add MCP servers, skills and hooks where on; devflow first. |

**Done when** a second test account sees nothing of the first and the attack
finds nothing critical or high.

## M5 — Distribution

| Id | Item |
|---|---|
| N5.1 | Signed binaries. Checksums and `devpit-node update` with rollback are in since 0.2.0; until releases are signed, trusting one is trusting GitHub and TLS. |
| N5.1b | A native Windows node (ConPTY in place of tmux, a Windows service). Until then Windows runs the Linux node inside WSL2. |
| N5.2 | Direct mode over Tailscale for the terminal stream. |
| N5.3 | Open the node repository (Apache-2.0): README, CONTRIBUTING, SECURITY. |
| C5.1 | Onboarding polish, including the optional devpit MCP registration in the operator's own Claude Code / Codex. |
| C5.2 | Docs and the product page on devpit.app. |

**Done when** someone outside installs the node and reaches a working agent
without help.

## M6 — Billing

Plans (Pro, Team), gateway, limits per plan, account portal.

## M7 — Apps

PWA with push and passkey approvals; Capacitor mobile (client only); desktop
shell around the web that embeds the node (Electrobun or Tauri, decided here).

## Later

Telegram and WhatsApp channels; personal connectors (email, calendar) as MCP
servers on the node; schedules and reminders; a node hosted by devpit.
