# @devpit/protocol v1

The contract between a node and devpit Agents. Lives in `packages/protocol`
(Zod schemas plus inferred types). The cloud imports the same package, so a
change breaks both builds together.

## Transport

- The node opens a WebSocket to `<cloud>/node` (relay mode) and keeps it:
  heartbeat, reconnect with backoff, a send queue while offline. The cloud URL
  is configurable (`--cloud`, `DEVPIT_NODE_CLOUD`, config). In the MVP it
  defaults to the local dev server `ws://127.0.0.1:8787/node`; production is
  `wss://agents.devpit.app/node`. Plain `ws://`/`http://` is accepted only for
  loopback hosts.
- The node token travels in the upgrade request's `Authorization: Bearer`
  header, never inside a message.
- JSON messages: `{ v: 1, type, id?, re?, ...payload }`. `id` on requests,
  `re` on their answers. `v` is the protocol's major version. A message is at
  most 1 MiB; anything larger, malformed or of an unknown type is dropped by
  the receiver (`decodeCloudToNode` / `decodeNodeToCloud` never throw).
- `hello` carries `protocol` (`major.minor`); the cloud answers
  `refused: outdated` when the node is too old, and stays compatible with the
  previous minor version (`isCompatible`).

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

## Pairing (ADR-0011)

A device grant over HTTPS JSON, in the style of devpit.app's `device_grants`
(schemas in `packages/protocol/src/pairing.ts`):

1. `devpit-node pair` creates the node's Ed25519 key pair and calls
   `POST <cloud>/api/node/grants` with `{ protocol, publicKey, name, os, arch,
   version }`. The cloud stores a grant (user code, hashed poll secret,
   expiry) and answers `{ grantId, userCode, verificationUri,
   verificationUriComplete?, pollSecret, interval, expiresIn }`.
2. The node prints the user code (`ABCD-EFGH`, devpit.app's alphabet) and the
   verification URL. The operator signs in on the web and approves that code.
3. The node polls `POST <cloud>/api/node/grants/poll` with `{ grantId,
   pollSecret }` every `interval` seconds and gets `pending`,
   `slow_down` (new interval), `approved` (`nodeId`, `accountId`, `token`),
   `denied` or `expired`. Errors answer `{ error }` with a non-2xx status.
   The answer never carries device keys: a key the cloud alone vouches for is
   not a trust root (ADR-0003). Enrolling a device on a node is a later flow,
   verified on the node itself.
4. The node stores the token and ids in `~/.devpit-node/credentials.json`
   (0600), next to its private key (0600).
   Device keys verify allow-lists and approvals once passkeys exist.

No code is typed from the web into the node.

## Signatures

Allow-lists and approvals are WebAuthn assertions made by a device over a
canonical JSON of the payload plus a nonce. The node verifies them against the
public keys of devices enrolled on the node through a flow it verifies itself
(ADR-0003, amendment), never against keys from the pairing answer. Later
device additions must be signed by an already enrolled device. In the MVP no
device is enrolled, so signed allow-lists and approvals are refused.
