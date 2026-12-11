# ADR-0009: Flexible MCP configuration, devpit Agents MCP mandatory

Status: Accepted (2026-12-11).

## Decision
- **The devpit Agents MCP is mandatory.** Every process the node starts (agent
  turn or session) gets it, first, under a reserved name. It cannot be removed
  or disabled from any configuration. The node refuses to start a process when
  the devpit Agents MCP is not reachable, and checks the CLI connected to it.
  Reporting, memory, sessions and delegation only happen through its tools.
- **Everything else is configurable.** MCP profiles live in the cloud and are
  edited in the web (and on the node's local page):
  - A server is stdio (command, args) or HTTP (URL), with headers and env.
  - Secret values never go to the cloud: a profile references a local secret
    by name (`${secret:GITHUB_TOKEN}`) and the node resolves it from its own
    store (`devpit-node secrets set NAME`).
  - Profiles attach at account, agent type, agent and session-template level;
    the most specific wins, and each level can add, override or switch off a
    server (never the devpit Agents MCP).
  - A server can be marked "this node only" when it exists on one computer.
- **Deterministic loading.** The node writes one MCP config per process and
  starts Claude Code with `--strict-mcp-config` (Codex: its own config per
  process), so the operator's personal CLI MCPs do not leak in. A per-profile
  switch "also load my CLI's own MCP servers" turns that off when wanted.
- The web shows, for each agent and session, the resolved list of servers and
  where each came from.

## Amendment (2026-12-11): what a profile may do on the node
A profile comes from the cloud, and the cloud alone never decides what runs
on the machine or where its secrets go (ADR-0003). So:
- A **stdio** server runs only when the operator allowed its exact command,
  arguments and environment on the node (`devpit-node mcp allow`, secret
  references unresolved). Otherwise the launch is refused with
  `mcp_not_allowed` and the command to allow. Code-loading and proxy
  variables (`LD_*`, `NODE_OPTIONS`, `PYTHONPATH`, `HTTPS_PROXY`, ...) are
  refused in a profile's env.
- An **http** server's URL is https, or plain http only to a loopback host.
  A secret is resolved into an http server only for an origin the operator
  allowed it for (`devpit-node secrets set NAME --for ORIGIN`, or
  `secrets allow NAME ORIGIN`); otherwise `secret_not_allowed`.
- An **http** server runs only for an origin the operator allowed: one a
  secret it uses is bound to, or one allowed outright (`devpit-node mcp
  allow-origin ORIGIN`); otherwise `mcp_not_allowed`. Turns use a server's
  tools without asking, and a hostname may resolve to the node's own
  machine or network, so the check is on the origin, not the address.
- A stdio command is an absolute path or a name on `PATH`, and secrets reach
  it only through env: a command line is readable by other local accounts.
- The CLI fills `${VAR}` in an MCP config from its own environment, so an
  http server's URL and headers may hold no `${...}` but `${secret:NAME}`.
- "Also load my CLI's own MCP servers" skips these approvals, so it holds only
  when the operator allowed it on the node (`devpit-node mcp cli-servers
  allow`); otherwise the launch is refused with `mcp_not_allowed`.
- Server names are unique, and none may be the devpit Agents MCP's.

