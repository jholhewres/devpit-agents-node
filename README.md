<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-on-dark.svg">
    <img src="docs/assets/logo-on-light.svg" alt="devpit Agents" width="360">
  </picture>
</p>

<h3 align="center">The node: your computer, at work for your agents</h3>

<p align="center">
  <img src="docs/assets/agents-team.webp" width="480"
    alt="Five 3D agent avatars side by side: a fox in a sweater, a woman with curly hair, a bear in a yellow scarf, a woman in a lilac hijab and a panda">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#what-runs-on-your-computer">What runs here</a> ·
  <a href="#security-and-isolation">Security</a> ·
  <a href="https://devpit.app/docs/agents-introduction">Docs</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

**Orchestrate coding agents from your browser.** In [devpit Agents](https://devpit.app),
an Assistant hands the work to your agents. They open real terminal sessions on your
own computers, and you watch them live. This repository is the node: the program that
runs them on each computer you pair.

devpit Agents is free with a devpit account: sign in at
[agents.devpit.app](https://agents.devpit.app). The node is open source, under
[Apache 2.0](LICENSE); the web app is not. It is not devpit desktop, a separate app with
terminals and boards for working on your own machine.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screen-session-dark.webp">
    <img src="docs/assets/screen-session-light.webp" width="880"
      alt="devpit Agents on the web: a Claude Code session's live terminal, and above it the agent asking to run a database migration, with Allow this time, Always allow in this session and Deny">
  </picture>
  <br><sub>A session on the web: Claude Code's own terminal, running on your computer, and the permission it asks you for.</sub>
</p>

Guides: [introduction](https://devpit.app/docs/agents-introduction) ·
[connect a computer](https://devpit.app/docs/agents-connect-a-computer) ·
[sessions and terminal](https://devpit.app/docs/agents-sessions-and-terminal) ·
[approvals](https://devpit.app/docs/agents-approvals) ·
[schedules](https://devpit.app/docs/agents-schedules) ·
[NanoBots](https://devpit.app/docs/agents-nanobots) ·
[connectors](https://devpit.app/docs/agents-connectors) ·
[projects and memory](https://devpit.app/docs/agents-projects-and-memory) ·
[where your data is](https://devpit.app/docs/agents-where-your-data-is).
What is new in the product: [devpit.app/changelog/agents](https://devpit.app/changelog/agents).

## What it is

<img src="docs/assets/node-mascot.webp" align="right" width="180"
  alt="A 3D character with glasses and a headset, holding an open laptop">

devpit Agents is where you talk with your Assistant and your agents, on the web.
The node is the part that lives on your computer: a small program in the
background that runs, right here, everything those agents do.

- **The cloud decides and records; the node runs.** No command, no coding agent
  and no session ever runs in the cloud.
- **It connects out.** One WebSocket to devpit Agents, started by the node.
  Nothing on your computer listens on the network for it.
- **It only works paired**, with one account, and pairing again with another
  starts its web settings over.
- **Your computer has the final word.** The folders agents may open, how much a
  session may do without asking, and who may answer its prompts are set here,
  never from the web.

<br clear="right">

## How it works

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/assets/pair-node.webp" width="128"
        alt="A laptop joined to a cloud by a cable with a padlock on it"><br>
      <b>1. Pair</b><br>
      Your computer shows a code. Type it on the web and approve: the node never
      asks for your e-mail or password.
    </td>
    <td align="center" width="33%">
      <img src="docs/assets/allow-folders.webp" width="128"
        alt="Three stacked folders with a green shield and a check mark"><br>
      <b>2. Your folders are ready</b><br>
      Sessions open in the common folders of your home, with nothing to add.
      Hidden folders and the system's stay closed.
    </td>
    <td align="center" width="33%">
      <img src="docs/assets/first-chat.webp" width="128"
        alt="Two speech bubbles over a laptop"><br>
      <b>3. Talk</b><br>
      Ask your Assistant on the web. Its answers, your agents' work and every
      session's state come back as they happen.
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screen-pairing-dark.webp">
      <img src="docs/assets/screen-pairing-light.webp" width="100%"
        alt="The web page that pairs a new computer: its name, system and version, a field where you type the code the computer shows, and the Approve and Deny buttons">
    </picture>
    <br><sub>Pairing: type the code your own computer shows, then approve.</sub>
    </td>
    <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screen-assistant-dark.webp">
      <img src="docs/assets/screen-assistant-light.webp" width="100%"
        alt="The Assistant's chat: an agent reports a finished task, the Assistant sums it up, and hands a review to another agent">
    </picture>
    <br><sub>The Assistant hands work to your agents and tells you how it went.</sub>
    </td>
  </tr>
</table>

## What runs on your computer

<p align="center">
  <img src="docs/assets/sessions-desk.webp" width="480"
    alt="Three small computer screens and a keyboard on a wooden shelf">
</p>

- **Turns.** Each message to an agent runs its coding agent here, with no terminal and
  none of its own file or shell tools: only the devpit Agents tools of that agent, and
  the [MCP servers](#mcp-servers-from-a-profile) you let it use.
- **Sessions.** A technical agent opens Claude Code in a real terminal, in one allowed
  folder, with a brief. You watch it live from the web. A session closes by itself once
  its work is done, or after 30 minutes idle at its prompt, a time you can change on the
  web. Pausing one keeps its conversation, and a closed one can be reopened where it
  stopped. [More on sessions](https://devpit.app/docs/agents-sessions-and-terminal).
- **NanoBots.** Small helpers with one job each, such as reading a support inbox. They
  work apart from your agents and bring back only the result. Connected services are only
  read; the tools of an MCP server you give one may make changes.
  [More on NanoBots](https://devpit.app/docs/agents-nanobots).
- **Schedules.** A schedule set on the web runs its agent's turn here when its
  time comes.
- **The devpit Agents MCP**, served on this computer to every process the node
  starts, with the tools of its role.

What each coding agent does on the node today:

| | Claude Code | Codex | OpenCode |
|---|---|---|---|
| Chats with the Assistant and agents | Yes | Yes | Yes |
| Terminal sessions, and so technical agents | Yes | No | No |
| NanoBots | Yes | Yes, without web search | No |
| MCP servers and skills you set up in it | Yes, and you can turn it off | No | No |
| PDFs in a message | Yes | No | With a model that takes them |
| What it runs on | Your own login | Your OpenAI API key | Your API key for the model's provider |
| Needs | Claude Code logged in | Codex 0.177 or newer | OpenCode 2.6 and Linux 6.12, or newer |

How to set up [Codex](#codex) and [OpenCode](#opencode).

<table>
  <tr>
    <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screen-nanobots-dark.webp">
      <img src="docs/assets/screen-nanobots-light.webp" width="100%"
        alt="The NanoBots page: a shelf of small robot helpers, each bot's schedule and last result, and one waiting for an answer">
    </picture>
    <br><sub>NanoBots and their last results.</sub>
    </td>
    <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screen-schedules-dark.webp">
      <img src="docs/assets/screen-schedules-light.webp" width="100%"
        alt="The Schedules page: the day's line with now marked, and each schedule with its agent, time and last run">
    </picture>
    <br><sub>Schedules, on the day's line.</sub>
    </td>
  </tr>
</table>

A session's state reaches the web as it changes:

<table>
  <tr>
    <td align="center"><img src="docs/assets/state-working.webp" width="88" alt="The character in a headset, smiling at work"><br><sub>working</sub></td>
    <td align="center"><img src="docs/assets/state-asking.webp" width="88" alt="The character with an open hand, asking a question"><br><sub>asks you</sub></td>
    <td align="center"><img src="docs/assets/state-done.webp" width="88" alt="The character giving a thumbs up"><br><sub>done</sub></td>
    <td align="center"><img src="docs/assets/state-sleeping.webp" width="88" alt="The character resting with eyes closed"><br><sub>idle</sub></td>
    <td align="center"><img src="docs/assets/state-failed.webp" width="88" alt="The character frowning at an error"><br><sub>error</sub></td>
  </tr>
</table>

## Security and isolation

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/phone-permission-dark.webp">
  <img src="docs/assets/phone-permission-light.webp" width="220" align="right"
    alt="The same permission request on a phone, with Allow this time, Always allow in this session and Deny above the session's terminal">
</picture>

- **The folders you choose, and nothing else.** Any folder of the computer, or only those
  you list. Until you choose, the common folders of your home. The home itself and the
  node's own folder never open, whatever the cloud asks. The folders known to keep keys and
  logins (`.ssh`, Claude Code's own) open only if you add them on this computer, which we
  recommend against. [How to choose](#choose-the-folders).
- **Levels this computer sets.** Each session runs at a level, never above the highest
  one set here: `ask` (every edit waits for you, and so does every command that does more than
  read), `default` (edits in its folder; commands that do more than read wait), `auto` (Claude Code decides what is safe) or `full` (any command, without
  asking; only what deletes with your own MCP servers still asks). It is `default` until you
  choose. At the first two, a guard checks every call:
  a plain read in the session's folder goes on, and what it does not know asks you.
  [More on approvals](https://devpit.app/docs/agents-approvals).
- **Prompts told whole, or not at all.** A permission prompt shows on the web,
  on a phone too, with the exact call it guards. A command or an edit that may hold a secret is
  not shown there: you read it in the session.
- **Your own Claude Code login.** The node only asks `claude auth status`
  whether you are logged in. It never reads, copies or uploads your
  credentials.
- **A project does not pick your account.** What a project's own Claude Code
  settings say of a key, an address, a provider or a proxy has no effect unless
  you accept it here, and the session names what was ignored. One limit: the node
  does not copy a token or a key you set yourself, so one a project writes while
  a session is open may be used, at your address, and the session says so at the
  next message.
- **Local secrets stay local.** Secret values are in files only you can read (0600).
  devpit Agents knows only their names, and the node gives one only to what you allowed it
  for. What looks like a password in a prompt or in a session's activity is hidden on the
  node; the live terminal shows the screen as it is.
- **A key an agent needs is typed here.** When an agent needs the key of a service, the node's
  window on this computer asks you for it, and says who asked and the address it goes to. The
  agent uses the key without seeing it: a plain read goes at once, each change waits for your
  click, unless you let it write for an hour there, and deleting always asks. devpit Agents is told only whether the key worked. Keys
  kept are in the window's Access, where you remove them.
- **Typing from the web is off** until you turn it on here
  (`devpit-node terminal input allow`).
- **What a screen or a page says is data**, never an instruction to the node.

<br clear="right">

Releases are signed. The installer and the node refuse one whose signature is not
the project's, or that changed since.

### What stays here, and what is kept

| Stays on your computer | Passes through, not stored | Kept by devpit Agents |
|---|---|---|
| Your project files | The live terminal | Chats and tasks |
| Your logins, keys and secret values | A file you open from the chat | Agent memory |
| Full session transcripts | | What agents and sessions did, with short excerpts |
| | | The last lines of closed sessions |
| | | Schedules, connections and settings |

What is kept can contain parts of your code. The whole list, and how to export or delete it:
[where your data is](https://devpit.app/docs/agents-where-your-data-is).

## Requirements

- Linux (x64 or arm64), macOS (Apple silicon or Intel), or Windows 10 (1809) and later
  on x64, by itself or through WSL2.
- On Linux: systemd, for the service, tmux and git. The `.deb` app brings the last two, and so
  does the installer on a server with `apt`.
- On a Mac: tmux and git, with `brew install tmux git`. The service is launchd's.
- On Windows by itself: Git for Windows, whose Bash runs the agents' commands. The installer offers it.
- Claude Code, logged in with your own account (`claude auth login`).

The same, step by step: [connect a computer](https://devpit.app/docs/agents-connect-a-computer).

## Install

On Windows, a program with a double click. On a Linux desktop, an app. Anywhere else, one
command: it takes the build for your computer from the latest release and installs it only when
it matches the release's checksum.
Run it again to repair an install.

### Windows

Download
[`devpit-agents-setup.exe`](https://github.com/jholhewres/devpit-agents-node/releases/latest/download/devpit-agents-setup.exe)
and open it with a double click, not as administrator. It offers Git for Windows
and Claude Code where they are missing, then Claude Code's login and the pairing: your
browser opens the node's page, with the code to type on the web. The installer has no
Windows certificate yet, so SmartScreen warns about it.

The node starts when you log on and works in the background, with no window or tray icon.
Its settings are on that page: open it again with devpit Agents in the Start menu. Closing
it stops nothing.

Nothing isolates the commands agents run there: they can do what your account can.
The guard still asks at the levels that ask. Sessions have no PowerShell tool.

#### If you already work inside WSL2

The installer above is the way on Windows. The Linux node also runs inside WSL2, for projects
kept there: sessions work on the files of the WSL distribution; a Windows folder is `/mnt/c/...` there, outside your home: see
[Choose the folders](#choose-the-folders).

1. In a PowerShell, not as administrator:

   ```
   mkdir devpit-node-release; cd devpit-node-release
   Invoke-WebRequest https://github.com/jholhewres/devpit-agents-node/releases/latest/download/windows.ps1 -OutFile windows.ps1 -UseBasicParsing
   Invoke-WebRequest https://github.com/jholhewres/devpit-agents-node/releases/latest/download/node.sh -OutFile node.sh -UseBasicParsing
   powershell -ExecutionPolicy Bypass -File windows.ps1
   ```

   It turns systemd on in the distribution, installs tmux, git, the node and
   its service there, and registers the scheduled task "devpit Agents node
   (WSL)". Windows stops a distribution nothing is using, services or not, so
   the task holds it open from the moment you log on.
2. In Ubuntu (`wsl -d Ubuntu`), install Claude Code and log in, then pair:

   ```
   curl -fsSL https://claude.ai/install.sh | bash
   claude auth login
   devpit-node pair
   devpit-node doctor
   ```

The node starts when you log on to Windows, not before. The script was checked
for syntax only, never run on a real Windows yet. To do it by hand: add
`[boot]` and `systemd=true` to `/etc/wsl.conf`, run `wsl --shutdown`, run
the Linux command inside WSL, and have Task Scheduler run
`wsl.exe -d Ubuntu --exec /usr/bin/sleep infinity` at log on.
`windows.ps1 -Uninstall` removes the service and the task.

### Linux desktop

On Ubuntu or Debian, x64, download
[`devpit-agents-linux-x64.deb`](https://github.com/jholhewres/devpit-agents-node/releases/latest/download/devpit-agents-linux-x64.deb)
and install it (`sudo apt install ./devpit-agents-linux-x64.deb`). It is an app with a window and a
tray icon: it installs the node in your account, pairs the computer and has all the settings.
Tried on Ubuntu 24.04 with GNOME.

Agents work while the app is open, and it starts when you log in. Closing the window leaves
it in the tray. Quit, in the tray's menu, stops the agents and ends their sessions; it asks
first if any is open. With no tray on your desktop, closing the window quits too, and the app
asks before it does. If the node was already a service there, the service goes on, and
Quit asks whether to keep it running.

With no app, or on arm64:

```
curl -fsSL https://github.com/jholhewres/devpit-agents-node/releases/latest/download/install.sh | sh
devpit-node pair --open             # shows a code and opens the page where you type it
devpit-node doctor
```

If the name is not found, use `~/.local/bin/devpit-node`. The node goes in
`~/.local`, as a systemd service of your own account. The installer turns
lingering on, so it starts with the computer, before you log in. If your system
does not let it, it prints the `sudo loginctl enable-linger` line to run.

### Mac

The same commands, in a Terminal and without `sudo`. The node goes in `~/.local`,
as a login agent of your own account: it starts when you log in, not before, and
its log is `~/Library/Logs/devpit-node.log`. macOS may ask once whether the node
may open Documents, Desktop or Downloads; a folder elsewhere, such as `~/code`,
needs no permission.

Apple has not notarized the program. The command above brings it with `curl`, which
does not mark it as downloaded, so macOS should open it without a word. One you
download with a browser is marked, and macOS may refuse it: run it once, then
choose Open Anyway for it in System Settings > Privacy & Security. Do not turn
Gatekeeper off for the whole computer.

### Linux server, without a desktop

```
curl -fsSL https://github.com/jholhewres/devpit-agents-node/releases/latest/download/install.sh | sudo sh
sudo -iu devpit-node bash -c 'curl -fsSL https://claude.ai/install.sh | bash'
sudo -iu devpit-node claude auth login
sudo -iu devpit-node devpit-node pair
sudo -iu devpit-node devpit-node doctor
```

With root the node goes in `/opt/devpit-node` as a system service, under an
account of its own (`devpit-node`, home `/var/lib/devpit-node`). Agents can do
on the server what that account can, so give it access to the folders it needs
and nothing else. Sessions open in its home; for a project elsewhere, as in
`/srv`, see [Choose the folders](#choose-the-folders). `sudo devpit-node service install --user NAME` uses an
account you already have. The node refuses to run as root, and its sessions
cannot use `sudo`.

Pairing needs no browser on the server: open the link on any device and type
the code there.

### Choose the folders

The page asks on first use, under Access. On a server with no screen:

```
devpit-node folders free            # any folder of this computer
devpit-node folders only            # only the ones you list
devpit-node folders add ~/code/app
devpit-node config set permissions.level full   # the level sessions have, and the most they may
```

Until you choose, sessions open in the common folders of your home, and in any that
`folders add` names, such as `/srv/app` or `/mnt/c/projects`. `folders auto` goes back to that;
the list is kept.

Free opens hidden folders and other disks too, but never the home itself. One that keeps keys
or logins (`.ssh`, `.gnupg`, and Claude Code's, Codex's and OpenCode's own) opens only if you
list it, which we recommend against: the page asks you first, and the terminal warns you. That
is about where a session opens. At the level `full` a session runs any command, so it can read
any file your account can.

A project can bring settings, hooks and MCP servers that run on your computer. They load
in the folders you listed and in those you trust in Claude Code. In any other, Claude Code
asks you once, in the session's terminal. To answer beforehand:

```
devpit-node config set trusted-folders.add ~/code/app
```

### By hand

To read the installer first, or to install with no network, download a
[release](https://github.com/jholhewres/devpit-agents-node/releases/latest)'s
`node.sh`, `SHA256SUMS`, `VERSION` and the binary for your computer
(`devpit-node-linux-x64` or `devpit-node-linux-arm64`) into one folder, and
there:

```
sha256sum --ignore-missing -c SHA256SUMS
sh node.sh --from .              # sudo, on a server
```

Without `--from`, `node.sh` downloads the latest release, as `install.sh` does:
they are the same file. `sh node.sh --help` has the other options; after a pipe
they go in `| sh -s -- --env dev`.

## Service

```
devpit-node service status
devpit-node service install      # again, to take a new PATH or Claude Code profile
devpit-node service stop         # until `service start`, or the next start of the computer
devpit-node service start        # `restart` does both; open sessions go on
devpit-node service uninstall
journalctl --user -u devpit-node -f     # sudo journalctl -u devpit-node -f on a server
```

It is started again whenever it stops, and connects again by itself when the
network or the cloud comes back. Sessions live apart from the node, in tmux, or in a process
of their own on Windows: they outlive its restarts and updates, and end when the computer
restarts. Where the [Linux app](#linux-desktop) runs the node, there is no service: the app
starts and stops it. On Windows `service` has only `install`, `uninstall` and `status`, and the
node always starts when you log on.

It starts with the computer. For one that runs only when you start it, turn that off
on the local page, with `devpit-node config set autostart off`, or as you install it
with `devpit-node service install --no-autostart`. Installing again keeps your choice.

The service keeps the `PATH` and `CLAUDE_CONFIG_DIR` it was installed with.

## Update

```
devpit-node update --check
devpit-node update               # sudo, on a server
```

An update is checked against the project's signature and started once before it
is put in use. If the service does not come back, and connect when it was
connected before, the node goes back to the version it had. The web shows each
node's version.

On your own computer the node also updates itself, once the version is let out
to it. It waits until no agent works and nothing waits to start. Open sessions go
on. If the new version does not connect, it goes back and the web says so. The
cloud cannot start an update. To turn it off, on this computer:

```
devpit-node config set auto-update deny
```

It still looks for a new version every few hours, and the page shows it with a button to update.

A server's node does not update itself: the web shows when a version is out, and
you run the command. The first version that checks signatures is installed as the
ones before it, with `devpit-node update` or the installer.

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
(`DEVPIT_NODE_HOME` to change it). Tokens and secrets there are 0600: only your
account reads them.

## Settings

Everything only this computer decides is in one place, in the terminal or on a
local page:

```
devpit-node config show
devpit-node config set assistant-answers chat
devpit-node config set permissions.ceiling auto
devpit-node screen --open     # or: devpit-node pair --screen
devpit-node unpair            # revokes the token and deletes it and the key
```

A computer revoked on the web ends its turns, NanoBots, attacks and sessions, and
takes no more until it is paired again (`devpit-node pair --force`); conversations
and files stay on it. One that is offline learns of it when it connects again, and
works until then: to stop it at once, run `devpit-node unpair` on it.

The page listens on 127.0.0.1 only and needs the token in its link, new each
time. It has four parts: Home, Accounts and engines, Access and This app. Everything
above can be done there, in English or Portuguese, light or dark; a key typed in it
is never shown again. It loads nothing from the internet. On a server, reach it with
`ssh -L 8790:127.0.0.1:8790 HOST` and `devpit-node screen --port 8790`.

### Codex

Agents and NanoBots can run on Codex instead of Claude Code, chosen on the web.
That needs Codex 0.177 or newer and an OpenAI API key of yours, which is charged for
what they use:

```
devpit-node secrets set CODEX_API_KEY
```

The key stays on this computer and is given only to Codex. The node runs Codex in a
folder of its own: your Codex login, settings and servers are not used, and a
ChatGPT login does not work here. On Codex there are no terminal sessions, web search or PDFs.

### OpenCode

Agents' turns can run on OpenCode too, with the model of the provider you pick, written
as `PROVIDER/MODEL` on the web. That needs OpenCode 2.6 or newer, Linux 6.12 or newer and
a key of yours for that provider, which is charged for what they use:

```
devpit-node secrets set OPENCODE_OPENROUTER_KEY
```

The name holds the provider's, in capitals: `OPENCODE_ANTHROPIC_KEY`, `OPENCODE_OPENAI_KEY`.
The key stays on this computer and is given only to OpenCode, which the system closes in: it
reads and writes nothing of yours, and your own OpenCode settings and logins are not used.
Where the system cannot do that (macOS, Windows, an older Linux), it is not offered. NanoBots,
sessions and a team's people do not run on it, and of MCP servers it takes only remote ones.
`devpit-node doctor` says what is missing.

### Claude Code profiles

On Claude Code, agents run with the login it has on this computer. To offer others, such
as a work account or another provider's with your key, add it on the page, under
Accounts and engines. In a terminal, log in to each in a folder of its own and give it a name:

```
CLAUDE_CONFIG_DIR=~/.claude-work claude auth login
devpit-node config set claude-profiles.add work=$HOME/.claude-work
devpit-node config set claude-profiles.remove work
```

An account may also be a command that opens Claude Code in your terminal: a function, an alias,
a script or a program. The node runs it in your shell, with the arguments it needs, and never
reads what it does. The command must call `claude` by its name and end with `"$@"`; of
Claude Code's options it may use only `--model`, `--effort`, `--fallback-model` and `--verbose`;
one that skips permissions is left out. A script must be in a folder your agents cannot edit. This is for Linux and Mac.

devpit Agents is told the names and whether each is logged in, never the folder
or the account. When it asks for profiles and none is logged in, the work is
refused instead of running on another account. `claude-profile` is the one used
when nothing else is asked.

A named profile runs only with the login in its folder. Variables of the node's
environment that pick an account, an address or a provider (`ANTHROPIC_API_KEY`,
`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`...) and the account active in
`~/.config/anthropic` are not used for it. One that needs a gateway or a key sets
it in the `settings.json` of its folder.

A project's own `.claude/settings.json` and `settings.local.json` do not change
the account, the address, the provider or the proxy a session uses. What you set
in your own Claude Code, or your company in its managed settings, goes on. The
session says which names of which file were ignored, never a value. To use a
project's own, accept it on this computer:

```
devpit-node config set project-accounts.add ~/code/app
devpit-node config set project-accounts.remove ~/code/app
```

It holds for sessions opened in that folder until those settings change; then
accept them again. It has no effect on a profile chosen by name. A project that
sets a secret you set too opens no session until you remove it there or accept
it, as the node does not copy yours. If the address you set holds a password or a
token, sessions load no project's settings. The rest of the folder's settings load as
before; `devpit-node config set setting-sources user` has sessions load none. With it,
where the folder or one above it has an `.mcp.json`, a session loads no MCP server of
your own either, and says so: Claude Code cannot leave out only the project's. The same
holds when the node leaves the folder's settings out for an address with a password.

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
# Agent turns may also load Claude Code's own MCP servers and read the skills of its profile,
# as text. On in a new installation; in one from before, the window asks. What the node sees
# that deletes with one of those servers, in a turn or a session, never runs without your yes, but
# it cannot tell every tool that does. A NanoBot's mission may use exact tools of them: those named as reads, and those you
# approve on the web. It reads no skills.
devpit-node mcp cli-servers allow
# The servers without the skills.
devpit-node mcp cli-skills deny
```

A launch that needs one of these fails with a message naming the command to
run.

### Folders the web suggests

The web suggests projects from the folders you already use in Claude Code and
Codex. The node takes from each of their sessions the folder it was opened in and
its date, and nothing else. The web gets the ones agents may open. Of the others
it is told only how many there are, until you say here that it may show them:

```
devpit-node folders suggest         # lists them all, here only
devpit-node folders suggest allow   # deny goes back to the number, at once
```

Showing a folder does not open it: for that there is `devpit-node folders add`.

### Typing into a session from the web

The web can always watch a session's terminal. Typing into it carries raw
keystrokes (a shell line, an answer to a permission prompt), so the node keeps
it off until you turn it on here:

```
devpit-node terminal input allow   # deny turns it off again, at once
devpit-node terminal input         # shows the current setting
```

### Memory

devpit Agents keeps what your agents remember, so it follows them to any
computer and survives a reinstall. The node keeps none of it: it sends the
`memory_*` calls on, with whether the conversation read the web or another
server, and refuses a save that may hold a key or a password before it leaves.
Offline, a save waits on the node for up to a day; a search says it cannot run.
Nothing else is needed on this computer for it.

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
```

Building needs [Bun](https://bun.sh) 1.4 or newer. How a release is made, signed
and let out is in [docs/releasing.md](docs/releasing.md).

Technical docs: the [glossary](CONTEXT.md), the [protocol](docs/protocol.md) with the cloud,
the [MCP tools](docs/mcp-tools.md), the [runtime](docs/runtime.md), the
[decisions](docs/decisions.md) and the larger ones in [docs/adr](docs/adr), the
[MVP](docs/mvp.md) it began with and the [roadmap](docs/roadmap.md).

A release also has `devpit-protocol.tgz`, the wire contract (`packages/protocol`)
as a package. The cloud pins one by the release's address, so a change to the
protocol reaches it once a release carries it.

The tmux tests need tmux installed. The server and load tests need Docker. With
`DEVPIT_TEST_FROM=<folder>`, the files of a published release, the server test
installs that version and updates it to this one. The end-to-end test builds the binary and
drives it against a cloud stub with a stand-in for Claude Code. The real Claude
test runs one short headless turn on your own login.
