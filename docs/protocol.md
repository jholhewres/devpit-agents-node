# @devpit/protocol v1

The contract between a node and devpit Agents. Lives in `packages/protocol`
(Zod schemas plus inferred types). The cloud imports the same package, so a
change breaks both builds together.

## Transport

- The node opens a WebSocket to `wss://agents.devpit.app/node` (relay mode) and
  keeps it: heartbeat, reconnect with backoff, a send queue while offline.
- JSON messages: `{ v: 1, type, id?, re?, ...payload }`. `id` on requests,
  `re` on their answers.
- `hello` carries `protocol`; the cloud answers `refused: outdated` when the
  node is too old, and stays compatible with the previous minor version.

## Messages (target for v1)

Cloud → node

| Type | Purpose |
|---|---|
| `welcome` / `refused` | Accept the node (`nodeId`, `accountId`) or refuse it (`invalid_token`, `revoked`, `outdated`, `replaced`). |
| `ping` | Keepalive. |
| `settings.set` | A settings change made in the web, with its version. |
| `allowlist.set` | A signed allow-list (list, device id, signature). |
| `turn.start` / `turn.cancel` / `turn.steer` | Run, stop or steer an agent turn. |
| `session.start` / `session.stop` / `session.send` / `session.read` | Drive tmux sessions. |
| `terminal.open` / `terminal.input` / `terminal.close` | Live pane stream for the web. |
| `tool.result` | Answer to a forwarded MCP tool call. |
| `approval.signed` | A device-signed approval for a critical action. |

Node → cloud

| Type | Purpose |
|---|---|
| `hello` | Token, protocol, node version, OS, capabilities. |
| `pong` | Keepalive answer. |
| `settings.state` | The node's settings and their version (on connect and on change). |
| `turn.event` / `turn.done` | Streamed events and result of a turn. |
| `tool.call` | A devpit MCP call to be answered by the cloud. |
| `session.state` | Session started, idle, busy, waiting on a question, ended. |
| `session.ended` | Exit state and screen tail (feeds automatic reports). |
| `terminal.output` | Pane bytes for an open terminal. |
| `approval.request` | A critical action waiting for a device signature. |
| `node.health` | CPU, memory, disk, CLI and tmux state. |

## Pairing

1. The web creates a short-lived one-time code for the account.
2. `devpit-node pair <code>` sends it with the node's public key; the cloud
   answers with a node token.
3. The node stores the token in `~/.devpit-node/credentials.json` (0600) and the
   public keys of the account's devices, used to verify allow-lists and
   approvals.

## Signatures

Allow-lists and approvals are WebAuthn assertions made by a device over a
canonical JSON of the payload plus a nonce. The node verifies them against the
device public keys it received at pairing (and later device additions, which
must themselves be signed by an existing device).
