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
  allow`); otherwise the launch is refused with `mcp_not_allowed`. A NanoBot's mission is
  given exact tools of them alone: those named as reads, and those the operator approved by
  name for that attempt of the run. Never one named as the open web, also when it is named as
  a read (ADR-0003, amendment of 2026-12-23).
- Server names are unique, and none may be the devpit Agents MCP's or start with
  `composio`, which connections use.


## Amendment (2026-12-12): the operator's connected services
The services the operator connected on the web (`docs/protocol.md`,
Connections) are MCP servers too, but no profile names them: the cloud sends
the ones this agent may use with each turn and session, with an address and a
token of the cloud's. The operator allows them by connecting the service and
choosing its agents and tools there, so the node's allow-list of origins does
not apply. Instead the address must be the paired cloud's.

The node does not write that address or token into the CLI's config. It serves
each connections server itself, next to the devpit Agents MCP and reached the
same way, and forwards. That keeps the cloud's token out of the files and
command lines a process can read, and lets the node hold writes to a signed
approval (ADR-0003) in turns and sessions alike, with no hook to go around.

## Amendment (2026-12-23): the CLI's own servers in the operator's turns
With the node's consent (`devpit-node mcp cli-servers allow`), a turn that the
operator's request is behind may read with the servers of its own CLI profile
unasked, and writes as the agent's level and its choice for connectors say: by
itself at `full` with free writes, with the operator's click on that very call
otherwise. The cloud says which turns those are, and the node checks each call
(`docs/decisions.md`). A turn that began anywhere else keeps the rules above.

## Amendment (2026-12-28): on by default, with the skills
The consent of `devpit-node mcp cli-servers allow` is given as a new installation is paired, and the
skills of the CLI's profile come with it, read through two tools of the devpit MCP (`skills_list`,
`skill_read`). What deletes with one of those servers asks at every level (ADR-0003, amendment of the
same day).
