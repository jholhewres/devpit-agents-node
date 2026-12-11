# Decisions log

Smaller decisions taken while building the MVP, for review. Larger ones are
ADRs in `docs/adr/`. Newest last.

- 2026-12-11 · Brief = `docs/mvp.md` plus this repo's N items, MVP cut; scope
  extended by the maintainer: `company` memory scope, learn tools, peer messaging.
- 2026-12-11 · Cut from the MVP (devflow epic #1): `install/node.sh` download
  (no releases yet; local build plus `devpit-node service install`), the local
  status page, `open` and `config` commands, `turn.steer`, Anchored capture
  hooks in sessions (N3.7; sessions use the `memory_*` tools), Codex detection,
  approvals, cloud-sent allow-lists (refused until they are signed).
- 2026-12-11 · Pairing is a device grant started by the node (ADR-0011).
- 2026-12-11 · The cloud URL is configurable (`--cloud`, `DEVPIT_NODE_CLOUD`,
  config) and defaults to `ws://127.0.0.1:8787/node` in the MVP; production is
  `wss://agents.devpit.app/node`. Plain `ws`/`http` only for loopback hosts.
- 2026-12-11 · The node token travels only in the WebSocket upgrade's
  `Authorization: Bearer` header, never in `hello` or any other message.
- 2026-12-11 · `@devpit/protocol` ships TypeScript source (no build step), zod
  as a peer dependency (^4); the cloud links it with
  `"@devpit/protocol": "file:../devpit-agents-node/packages/protocol"`.
- 2026-12-11 · Wire ids (nodes, accounts, agents, tasks, sessions) match
  `[A-Za-z0-9_-]{1,128}`, so they are safe in paths and tmux names; ULIDs fit.
- 2026-12-11 · Messages are at most 1 MiB; decoders never throw and report only
  paths and codes of invalid fields, never values (no token in an error).
- 2026-12-11 · Compatibility: same major, and a minor no older than the
  previous one; a newer minor is accepted.
- 2026-12-11 · Biome formats code only; Markdown docs are left as written.
- 2026-12-11 · The pairing answer carries no device keys (attack h7 on item 3):
  the node does not take a trust root from the cloud's word. Device
  enrolment, for signed allow-lists and approvals, is a later flow verified on
  the node.
- 2026-12-11 · One-line peer text (names, versions, refusal and error
  messages, verification URLs) refuses control and bidi characters; a
  verification URL on plain http is accepted only for a loopback host; a
  decode error echoes an unknown `type` only when it looks like a type name.
