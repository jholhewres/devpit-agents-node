# Changelog

## Unreleased

- `devpit-node screen` (or `pair --screen`): a page on 127.0.0.1 to pair, change
  this node's settings and see what stays on the computer.
- `devpit-node config show|set`: the settings only this computer changes, in one
  place, with the Claude Code profile agents use.
- `devpit-node unpair`: revokes the node's token, deletes it and the key, and
  ends its sessions.
- The web is told the node's permission levels and what `doctor` finds.

## 0.2.0

- The node runs as a service: your own on a desktop (`systemd --user`, started
  at boot), or a server's under its own account. It is started again whenever
  it stops, and tmux sessions outlive its restarts.
- `--env prod|dev`: production and a local devpit Agents side by side, with
  nothing shared. Production is the default cloud.
- `devpit-node update`, checked against the release's checksums, goes back to
  the previous version by itself when the new one does not come up.
- `devpit-node doctor` checks everything the node needs and prints how to fix
  each thing.
- Installers for Linux (`node.sh`) and for Windows through WSL2 (`windows.ps1`).
- The node refuses to run as root, and a server's sessions cannot use `sudo`.
- Pairing with another account ends the sessions the first one opened.
- A permission prompt keeps one id, so an answer to it is no longer refused as
  closed now and then.
- An agent may approve only plain reads for the operator; every edit asks the
  operator.
