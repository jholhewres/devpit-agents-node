# ADR-0006: The devpit MCP is served by the node, per process and category

Status: Accepted (2026-12-10).

## Decision
- The node serves one MCP endpoint (Streamable HTTP). Agent turns reach it
  on 127.0.0.1; sessions, which outlive the node, reach it only through the
  node's private Unix socket, via the stdio relay `devpit-node mcp-proxy`
  (decided 2026-12-11, see docs/decisions.md). Each agent turn and session it
  starts gets an MCP config with a token scoped to that process, its account,
  its task and its tool category.
- Categories: `assistant`, `technical`, `normal`, `session`. A process sees
  only its category's tools.
- Local tools (tmux, screen, allow-list checks) are answered by the node; the
  rest are forwarded to the cloud over the node's connection.
- The MCP is wired automatically into everything devpit starts, so it works
  from the first chat. Onboarding also offers to register it in the operator's
  own Claude Code / Codex config (optional, reversible).

## Ruled out
- An MCP hosted by the cloud: needs a cloud credential inside each CLI process
  and cannot reach tmux.
