# devpit Agents — node

Pair your computer with [devpit Agents](https://agents.devpit.app) and let your
agents work on it. The node runs your own Claude Code, opens tmux sessions in
the folders you allow, and reports everything back to the web.

Status: MVP. See `docs/mvp.md`, `docs/protocol.md`, `docs/mcp-tools.md`,
`docs/decisions.md` and `CHANGELOG.md`. License: Apache-2.0.

## Requirements

- Linux (x64 or arm64), or Windows through WSL2. On macOS the node runs from a
  build, without a service for now.
- systemd, for the service.
- tmux and git. The installer adds them on a server.
- Claude Code, logged in with your own account (`claude auth login`). The node
  only asks `claude auth status` whether you are logged in; it never reads your
  credentials.
- Optional: Anchored on the `PATH`, for memory that lasts across restarts.

## Install

A release has the binaries, their checksums (`SHA256SUMS`), `node.sh` and
`windows.ps1`. While the repository is private, get its files with the GitHub
CLI, logged in with access to it:

```
gh release download --repo jholhewres/devpit-agents-node --dir devpit-node-release
cd devpit-node-release
```

`--from .` installs from that folder. Without it, `node.sh` fetches the latest
release itself.

### Linux desktop

```
sh node.sh --from .
devpit-node pair                    # shows a code and a link; approve it on the web
devpit-node folders add ~/code/app  # the only folders sessions may open
devpit-node doctor
```

The node goes in `~/.local`, as a systemd service of your own account. The
installer turns lingering on, so it starts with the computer, before you log
in. If your system does not let it, it prints the `sudo loginctl
enable-linger` line to run.

### Linux server, without a desktop

```
sudo sh node.sh --from .
sudo -iu devpit-node bash -c 'curl -fsSL https://claude.ai/install.sh | bash'
sudo -iu devpit-node claude auth login
sudo -iu devpit-node devpit-node pair
sudo -iu devpit-node devpit-node folders add /srv/app
sudo -iu devpit-node devpit-node doctor
```

With root the node goes in `/opt/devpit-node` as a system service, under an
account of its own (`devpit-node`, home `/var/lib/devpit-node`). Agents can do
on the server what that account can, so give it access to the folders it needs
and nothing else. `sudo devpit-node service install --user NAME` uses an
account you already have. The node refuses to run as root, and its sessions
cannot use `sudo`.

Pairing needs no browser on the server: open the link on any device and check
the code.

### Windows (WSL2)

The node needs tmux, so on Windows it runs inside WSL2. Sessions work on the
files of the WSL distribution; a Windows folder is `/mnt/c/...` there.

1. In an administrator PowerShell, then restart the computer:

   ```
   wsl --install -d Ubuntu
   ```

2. Open Ubuntu once, to create your account in it.
3. In a normal PowerShell, in the release's folder:

   ```
   powershell -ExecutionPolicy Bypass -File windows.ps1 -From .
   ```

   It turns systemd on in the distribution, installs tmux, git, the node and
   its service there, and registers the scheduled task "devpit Agents node
   (WSL)". Windows stops a distribution nothing is using, services or not, so
   the task holds it open from the moment you log on.
4. In Ubuntu (`wsl -d Ubuntu`), install Claude Code and log in, then pair:

   ```
   curl -fsSL https://claude.ai/install.sh | bash
   claude auth login
   devpit-node pair
   devpit-node folders add ~/code/app
   devpit-node doctor
   ```

The node starts when you log on to Windows, not before. The script was checked
for syntax only, never run on a real Windows yet. To do it by hand: add
`[boot]` and `systemd=true` to `/etc/wsl.conf`, run `wsl --shutdown`, run
`sh node.sh` inside WSL, and have Task Scheduler run
`wsl.exe -d Ubuntu --exec /usr/bin/sleep infinity` at log on.
`windows.ps1 -Uninstall` removes the service and the task. A native Windows
node, with no WSL, is not planned for now (`docs/roadmap.md`).

## Service

```
devpit-node service status
devpit-node service install      # again, to take a new PATH or Claude Code profile
devpit-node service uninstall
journalctl --user -u devpit-node -f     # sudo journalctl -u devpit-node -f on a server
```

It is started again whenever it stops, and connects again by itself when the
network or the cloud comes back. Sessions live in tmux, apart from the node:
they outlive its restarts and updates, and end when the computer restarts.

The service keeps the `PATH` and `CLAUDE_CONFIG_DIR` it was installed with.

## Update

```
devpit-node update --check
devpit-node update               # sudo, on a server
```

An update is checked against the release's checksums and started once before it
is put in use. The checksums come with the release and nothing is signed yet:
they catch a broken download, not a release someone replaced on GitHub. If the service does not come back, and connect when it was
connected before, the node goes back to the version it had. The web shows each
node's version.

## Production and local development

`--env prod` (the default) is agents.devpit.app. `--env dev` is a devpit Agents
server running on this computer. Each has its own pairing, keys, settings,
folders, sessions and service, so both can run at once:

```
devpit-node --env dev pair --cloud http://127.0.0.1:8787
devpit-node --env dev service install    # devpit-node-dev.service
devpit-node --env dev status
```

`DEVPIT_AGENTS_ENV=dev` does the same as the flag. The node then talks only to
the cloud it was paired with; moving it to another means `pair --cloud URL
--force`. A cloud without TLS is taken only on this computer: for one on
another, use `ssh -L 8787:127.0.0.1:8787 HOST`.

The state is in `~/.devpit-node`, or `~/.devpit-node-dev` for dev
(`DEVPIT_NODE_HOME` to change it). Tokens and secrets there are 0600 and never
leave the computer.

## Settings

Everything only this computer decides is in one place, in the terminal or on a
local page:

```
devpit-node config show
devpit-node config set folders.add ~/code/app
devpit-node config set permissions.ceiling auto
devpit-node screen --open     # or: devpit-node pair --screen
devpit-node unpair            # revokes the token and deletes it and the key
```

The page listens on 127.0.0.1 only and needs the token in its link, new each
time. It shows the pairing, edits the settings and lists what stays on the
computer and what devpit Agents keeps. On a server, reach it with
`ssh -L 8790:127.0.0.1:8790 HOST` and `devpit-node screen --port 8790`.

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
bun run build               # dist/devpit-node for this platform
bun run release             # a release's files, in dist/release
DEVPIT_TEST_DOCKER=1 bun test apps/daemon/test/docker    # a clean Ubuntu server
DEVPIT_TEST_LOAD=ci bun test apps/daemon/test/load       # the node under load, in a container
DEVPIT_TEST_REAL_CLAUDE=1 bun test packages/core/test/real-claude.test.ts
DEVPIT_TEST_ANCHORED=1 bun test packages/core/test/memory.test.ts
```

Building needs [Bun](https://bun.sh) 1.4 or newer. A release is a `v*` tag:
set the version in `apps/daemon/package.json`, add it to `CHANGELOG.md` and push
the tag; CI builds and publishes the files.

The tmux tests need tmux installed. The server and load tests need Docker. With
`DEVPIT_TEST_FROM=<folder>`, the files of a published release, the server test
installs that version and updates it to this one. The end-to-end test builds the binary and
drives it against a cloud stub with a stand-in for Claude Code. The real Claude
test runs one short headless turn on your own login.
