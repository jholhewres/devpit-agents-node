#!/bin/sh
# Installs the devpit Agents node on Linux or macOS, or on Windows inside WSL2.
# A release has it under two names, node.sh and install.sh.
#
#   curl -fsSL https://github.com/jholhewres/devpit-agents-node/releases/latest/download/install.sh | sh
#
#   | sh         your own account: ~/.local, a service of yours
#   | sudo sh    a Linux server: /opt, a system service under its own account
#
# Options, after `sh node.sh` or `| sh -s --`:
#
#   --env prod|dev    which devpit Agents the service is for (default prod)
#   --from DIR|URL    a release's files, in place of the latest release
#   --no-service      install the command only
#   --unsigned        with --from DIR: take a build of your own, which nobody signed
#
# Each version goes in its own folder, checked against the release's checksums
# and their signature, and `devpit-node update` replaces it later. Run it again
# to repair an install.
set -eu

# One block: piped from curl, it is read whole before any of it runs.
{
RELEASES="https://github.com/jholhewres/devpit-agents-node/releases"
# The latest has every system's program; `newest` names the one out for Linux before the Mac's are in.
LATEST="$RELEASES/latest/download"
NEWEST="$RELEASES/download/newest"
# What releases are signed with, and the reserve, as in apps/daemon/src/signature.ts.
RELEASE_KEYS="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILNhISUGST8byyLtMymDZe6JISqBnKSUMiOVv8vZ9Nyv,ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIJixLeJk4vwVOhe4LvIMn9OL9LhGfyqJKM8WAkPgq0M"

say() { printf '%s\n' "$*"; }
die() { printf 'devpit-node install: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

env_name=prod
from=
service=1
unsigned=
while [ $# -gt 0 ]; do
  case "$1" in
    --env) [ $# -ge 2 ] || die "--env needs prod or dev"; env_name=$2; shift 2 ;;
    --from) [ $# -ge 2 ] || die "--from needs a folder or a URL"; from=$2; shift 2 ;;
    --system) [ "$(id -u)" = 0 ] || die "--system needs root: run it with sudo"; shift ;;
    --no-service) service=; shift ;;
    --unsigned) unsigned=1; shift ;;
    -h | --help) sed -n '2,21s/^# \{0,1\}//p' "$0" 2>/dev/null || say "sh node.sh [--env prod|dev] [--from DIR|URL] [--no-service] [--unsigned]"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done
case "$env_name" in prod | dev) ;; *) die "--env is prod or dev" ;; esac

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "this installer is for Linux and macOS (on Windows, run it inside WSL2)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "no build for $(uname -m)" ;;
esac
# A Terminal under Rosetta calls an Apple chip Intel.
if [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then arch=arm64; fi
asset="devpit-node-$os-$arch"
[ "$os" = linux ] || [ "$(id -u)" != 0 ] || die "on a Mac, run it as yourself, without sudo"
# As `devpit-node update` takes it: a password there would be printed and shown to `ps`.
case "$from" in
  https://*)
    host=${from#https://}
    case "${host%%/*}" in *@*) die "--from takes no user or password in the address" ;; esac ;;
esac

case "$unsigned$from" in 1 | 1*://*) die "--unsigned is only for --from a folder" ;; esac

if [ "$(id -u)" = 0 ]; then
  root=/opt/devpit-node
  bin=/usr/local/bin
else
  root="${XDG_DATA_HOME:-$HOME/.local/share}/devpit-node"
  bin="$HOME/.local/bin"
fi

# WSL starts systemd only when its configuration says so; without it there is no service.
if [ -n "$service" ] && [ "$os" = linux ] && [ ! -d /run/systemd/system ]; then
  if grep -qi microsoft /proc/version 2>/dev/null; then
    say "systemd is off in this WSL. Turn it on, then run this again:"
    say "  printf '[boot]\\nsystemd=true\\n' | sudo tee -a /etc/wsl.conf"
    say "  wsl --shutdown     (in Windows; then open WSL again)"
    exit 1
  fi
  die "no systemd here: use --no-service and keep \`devpit-node run\` up with your own supervisor"
fi

# What the node drives: tmux holds the sessions, git keeps project memory apart.
missing=
tools="tmux git"
case "$from" in "" | *://*) tools="$tools curl" ;; esac
for tool in $tools; do has "$tool" || missing="$missing $tool"; done
# It checks the release's signature.
if [ -z "$unsigned" ] && ! has ssh-keygen; then
  if has dnf; then missing="$missing openssh"; else missing="$missing openssh-client"; fi
fi
if [ -n "$missing" ]; then
  if [ "$(id -u)" = 0 ] && has apt-get; then
    say "Installing$missing..."
    # shellcheck disable=SC2086 # two plain words
    { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $missing; } >/dev/null
  elif [ "$(id -u)" = 0 ] && has dnf; then
    # shellcheck disable=SC2086
    dnf install -y -q $missing
  elif [ "$os" = darwin ]; then
    say "Missing:$missing. Install them with Homebrew (https://brew.sh): brew install$missing"
  else
    say "Missing:$missing. Install them with your package manager; \`devpit-node doctor\` checks."
  fi
fi

mkdir -p "$root/versions" "$bin"
scratch=$(mktemp -d "$root/.staging-XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' INT TERM

from_web() { # base, file
  has curl || die "curl is needed to download"
  curl -fsSL --proto '=https' --proto-redir '=https' -o "$scratch/$2" "$1/$2"
}

sum() { # file
  if has sha256sum; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

release=$LATEST
look() { # file
  case "$from" in
    https://*) from_web "${from%/}" "$1" ;;
    *://*) die "a release comes over https or from a folder" ;;
    ?*) cp "$from/$1" "$scratch/$1" ;;
    *) from_web "$release" "$1" ;;
  esac
}
get() { look "$1" || die "could not get $1 from ${from:-$release}"; } # file
named() { # the version in VERSION
  named=$(head -c 32 "$scratch/VERSION" | tr -d '\n')
  printf '%s' "$named" | grep -Eq '^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$'
}
newer() { printf '%s\n' "$1" "$2" | sort -t . -k 1,1n -k 2,2n -k 3,3n | tail -n 1; }

get VERSION
named || die "the release names no version"
version=$named
if [ -z "$from" ] && [ "$os" = linux ] && from_web "$NEWEST" VERSION 2>/dev/null && named &&
  [ "$named" != "$version" ] && [ "$(newer "$named" "$version")" = "$named" ]; then
  early=$named
  if from_web "$RELEASES/download/v$early" VERSION 2>/dev/null && named && [ "$named" = "$early" ]; then
    version=$early
    release="$RELEASES/download/v$early"
  fi
fi
# As it was before the look at the other one.
printf '%s\n' "$version" > "$scratch/VERSION"
# An old release in the latest one's place is not taken for it.
if [ -z "$from" ] && now=$(readlink "$root/current"); then
  now=${now##*/}
  [ "$(newer "$now" "$version")" = "$version" ] || die "$now is installed and is newer than the release, $version; nothing was installed"
fi
say "Installing devpit-node $version in $root..."
# One still without the Mac's programs has the others' checksums under a name of their own.
sums=SHA256SUMS
look $sums 2>/dev/null || { sums=SHA256SUMS-early; look $sums 2>/dev/null; } || die "could not get SHA256SUMS from ${from:-$release}"
if [ -z "$unsigned" ]; then
  has ssh-keygen || die "ssh-keygen is needed to check the release's signature: install OpenSSH's client"
  get $sums.sig
  printf '%s\n' "$RELEASE_KEYS" | tr ',' '\n' | sed 's/^/devpit-node /' > "$scratch/keys"
  ssh-keygen -Y verify -f "$scratch/keys" -I devpit-node -n devpit-node-release \
    -s "$scratch/$sums.sig" < "$scratch/$sums" >/dev/null 2>&1 ||
    die "the release's signature is not the project's; nothing was installed"
fi
get "$asset"
for file in VERSION "$asset"; do
  want=$(awk -v f="$file" '$2 == f || $2 == "*" f { print $1 }' "$scratch/$sums")
  got=$(sum "$scratch/$file")
  [ -n "$want" ] && [ "$want" = "$got" ] || die "$file does not match its checksum; nothing was installed"
done

# Not "version": on a Mac that is the VERSION beside it.
mkdir "$scratch/new"
mv "$scratch/$asset" "$scratch/new/devpit-node"
chmod 755 "$scratch/new" "$scratch/new/devpit-node"
[ "$("$scratch/new/devpit-node" --version)" = "$version" ] || die "the binary does not run here"
if [ -f "$root/versions/$version/devpit-node" ]; then
  # Open sessions call this very file: it is replaced in one rename, never missing.
  mv -f "$scratch/new/devpit-node" "$root/versions/$version/devpit-node"
else
  rm -rf "$root/versions/$version"
  mv "$scratch/new" "$root/versions/$version"
fi
ln -sfn "versions/$version" "$scratch/current"
# The link itself in one rename: -T is GNU's, -h is macOS's.
if [ "$os" = darwin ]; then
  mv -fh "$scratch/current" "$root/current"
else
  mv -T "$scratch/current" "$root/current"
fi
ln -sfn "$root/current/devpit-node" "$bin/devpit-node"
say "Installed $bin/devpit-node"

case ":$PATH:" in
  *":$bin:"*) node=devpit-node ;;
  *) node="$bin/devpit-node"; say "Add $bin to your PATH to run it by name." ;;
esac
[ "$env_name" = prod ] || node="$node --env $env_name"

app_home=.devpit-node
[ "$env_name" = prod ] || app_home=.devpit-node-$env_name
if [ -n "$service" ] && [ "$(id -u)" != 0 ] && [ -e "${DEVPIT_NODE_HOME:-$HOME/$app_home}/app.json" ] &&
  [ ! -e "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/${app_home#.}.service" ] &&
  [ ! -e "$HOME/Library/LaunchAgents/app.devpit.agents-node$([ "$env_name" = prod ] || echo ".$env_name").plist" ]; then
  say "The devpit Agents app runs this node: open it again to use this version."
  service=
fi
if [ -n "$service" ]; then
  # The service looks for tmux, git and claude on the PATH it is installed with.
  PATH="$bin:$PATH" "$bin/devpit-node" --env "$env_name" service install
  [ "$(id -u)" = 0 ] && exit 0
fi
if [ "$(id -u)" = 0 ]; then
  say ""
  say "The node does not run as root: run it as an account of its own, for example"
  say "  useradd --system --create-home --shell /bin/bash devpit-node"
  say "  sudo -iu devpit-node $node pair, then $node run"
  exit 0
fi
say ""
say "Next:"
say "  $node pair                 shows a code; approve it from any device"
say "  $node doctor               checks everything, with how to fix it"
}
