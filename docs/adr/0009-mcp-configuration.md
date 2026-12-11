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
