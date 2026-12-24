# ADR-0016: CLIs that speak the Agent Client Protocol run closed in

Status: Accepted (2026-12-24). Extends ADR-0013, within ADR-0003 and ADR-0004.

## Context
Claude Code and Codex each have an engine that knows how to turn every tool of theirs
off and to check that it is off. Other CLIs speak one protocol, the Agent Client Protocol
(ACP), so one engine could run them all. But ACP says how to talk to a CLI, not how to hold
it: it does not list the tools a CLI has, a CLI need not ask before it uses one, and none has
to say that an MCP server failed. What the node checks of the first two it could not check here.

## Decision

### One engine, and a manifest for each CLI
- `acp/engine.ts` runs any CLI that speaks version 1 of ACP; another version is refused before
  anything is said. `acp/manifest.ts` holds what differs: its program, the oldest version, its
  settings, how it names a tool and where its key is kept.
- A CLI enters by a manifest that is written, tested and released with the node. None is taken
  from the web, from a registry or from the computer's settings.
- The first is **OpenCode**, 2.6 or newer.

### The kernel holds it, not the protocol
- The process is started by `devpit-node closed-cli`, which closes it in and then becomes it.
  It reads the system's programs and its own folder, writes in its own folder alone, signals no
  other process and opens no local socket of the computer's (Landlock and seccomp). Before it
  becomes the CLI it tries what must fail; if any works, nothing runs.
- Where that is not possible (macOS, Windows, Linux older than 6.12) the engine **is not
  offered**. There is no way to run it open.
- Its home is a folder of the agent's own, `engines/<cli>` in the agent's folder. None of the
  person's settings, logins, skills, servers or projects is seen, and no agent sees another's.
- The network stays open, as its model is there, and with it what listens on this computer's
  own ports. It has no tool that uses it: see what is left, below.
- `/proc` can be read, as its runtime needs it: the command line of other processes shows, their
  environment and memory do not.

### What it is given
- Its environment is written from nothing: `PATH`, the language, its settings and one key. No
  variable of the person's goes in.
- Its settings deny every tool, then allow those of the MCP servers it is given. Sharing,
  updates, snapshots, plugins and its other agents are off.
- OpenCode fills `{env:NAME}` and `{file:PATH}` in its settings, the prompt included. The node
  escapes both, so text in a prompt cannot bring the key or a file in.
- The devpit Agents MCP is mandatory (ADR-0009 of the cloud). ACP does not say whether a server
  connected, so the node looks at its own side: nothing is said to the CLI until it asked the
  devpit MCP for its tools.
- Servers that are programs of this computer's are refused: they could not run closed in with it.

### What the node judges
- It lists no tools, so none can be judged at the start. A tool that is not of a server it was
  given and that **ran** is told as a tool it had: the same judge as the other engines' ends the
  turn. One that failed did nothing.
- When it asks for a permission the answer is no. Its mode and model are checked in each
  conversation, new or resumed, before anything is said.

### The key
- Each provider's key is a local secret, `OPENCODE_<PROVIDER>_KEY`, never sent to the cloud, never
  given to an MCP server, and never in the CLI's settings or files. The model names the provider:
  `openrouter/some-model`. Only that provider may be used, with that key alone.
- With no key for it the turn is refused with the command that keeps one. It never runs on
  another engine, provider or key instead.
- Of an error of the provider's the cloud is told the node's own words; the rest goes to the
  local log, without the key.

### What it can do
`resume` and `reportsUsage`: yes (tokens, without the cost; none told stays unknown).
`interrupt`, `compact`, `asksPermission`, `webSearch`, `ownServers`, `turnTools`,
`resumesAnywhere` and `secretAddresses`: no. `folderLimit`: the kernel.

It runs agents' turns alone. NanoBots, sessions in the terminal and a team's people do not run
on it yet.

### The wire
The cloud learns of it by the capability `engine.opencode`, and not from `clis`: a cloud from
before it refuses a name that it does not know.

### Tests
The contract tests of ADR-0013 run over it with a CLI of the tests'.
`real-opencode.test.ts` runs OpenCode itself, closed in: its tools and prompt, resuming, a stop in
the middle, a tool of its own asked for, and all its own tools let loose, where only the kernel is
left. Run it before `min` or the settings change.

## What is left
- A bug in OpenCode, or a tool of its own that its settings no longer deny, would have the network
  and the agent's own folder, the key included. The node ends the turn once the tool ran, not before.
- Another program of this computer's that listens on a port with no login can be reached.

## Consequences
- Another CLI that speaks ACP is a manifest, a row here and a pass of both sets of tests.
- An agent on it reads no file of the person's: work in a repository goes to a session, as it
  does for the other engines.
