# devpit Agents — node

Pair your computer with [devpit Agents](https://agents.devpit.app) and let your
agents work on it. The node runs your own Claude Code, opens tmux sessions in
the folders you allow, and reports everything back to the web.

Status: MVP, built from source. The install script and releases come later.
See `docs/mvp.md`, `docs/protocol.md`, `docs/mcp-tools.md` and
`docs/decisions.md`. License: Apache-2.0.

## Requirements

- Linux (x64/arm64), macOS, or Windows through WSL.
- [Bun](https://bun.sh) 1.4 or newer, to build.
- tmux.
- Claude Code, logged in with your own account (`claude auth login`). The node
  only asks `claude auth status` whether you are logged in; it never reads your
  credentials.
- Optional: Anchored on the `PATH`, for memory that lasts across restarts.

## Build

```
bun install
bun run build                 # dist/devpit-node for this platform
```

## Use

```
devpit-node pair --cloud URL        # shows a code; approve it on the web
devpit-node folders add ~/code/app  # the only folders sessions may open
devpit-node run                     # stays connected until Ctrl-C
devpit-node status
devpit-node doctor                  # checks tmux, Claude Code and its login, pairing, folders
```

Pairing needs the cloud named: `--cloud http://127.0.0.1:8787` for a devpit
Agents server running locally (the base URL, or its `ws://.../node` form), or
`DEVPIT_NODE_CLOUD`. The node then talks only to the cloud it was paired with;
moving it to another means `devpit-node pair --cloud URL --force`.
`devpit-node pair --name studio` names the node.

To keep the node running in the background as a user service (systemd user
unit, or launchd on macOS):

```
devpit-node service install
sudo loginctl enable-linger "$USER"   # Linux: start at boot without a login
```

The node keeps its state in `~/.devpit-node` (`DEVPIT_NODE_HOME` to change
it). Tokens and secrets there are 0600 and never leave the computer.

### MCP servers from a profile

MCP profiles are edited on the web. The node still decides what runs on the
computer:

```
# A stdio server runs only when its exact command line is allowed here.
devpit-node mcp allow --env 'TOKEN=${secret:GITHUB_TOKEN}' -- npx -y @scope/server
devpit-node mcp list

# Secrets stay on the node (value read from stdin). An http server
# receives one only at an origin you allowed it for.
devpit-node secrets set GITHUB_TOKEN --for https://mcp.example.com
devpit-node secrets allow GITHUB_TOKEN https://other.example

# An http server without a secret, allowed by its origin.
devpit-node mcp allow-origin https://mcp.example.com
# Agent turns may also load Claude Code's own MCP servers; sessions never do.
devpit-node mcp cli-servers allow
```

A launch that needs one of these fails with a message naming the command to
run.

### Typing into a session from the web

The web can always watch a session's terminal. Typing into it carries raw
keystrokes (a shell line, an answer to a permission prompt), so the node keeps
it off until you turn it on here:

```
devpit-node terminal input allow   # deny turns it off again, at once
devpit-node terminal input         # shows the current setting
```

### Memory

Agents keep memory through a local Anchored install
found on `PATH` or in `~/.anchored/bin`, with `git` to keep each scope apart.
Without them the node still runs, and memory lasts only while it does.

## Develop

```
bun run dev                 # the node from source, against the local cloud
bun run check               # biome + typecheck
bun test                    # unit, tmux integration and the end-to-end test
DEVPIT_TEST_REAL_CLAUDE=1 bun test packages/core/test/real-claude.test.ts
DEVPIT_TEST_ANCHORED=1 bun test packages/core/test/memory.test.ts
```

The tmux tests need tmux installed. The end-to-end test builds the binary and
drives it against a cloud stub with a stand-in for Claude Code. The real Claude
test runs one short headless turn on your own login.
