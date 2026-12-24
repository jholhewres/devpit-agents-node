# ADR-0004: Official CLIs with the operator's own login

Status: Accepted (2026-12-10).

## Decision
- Agents and sessions run the operator's installed `claude` and `codex`
  binaries, logged in with the operator's own account, on the operator's node.
- The node never reads, copies, uploads or proxies CLI credentials. It may ask
  a CLI whether it is logged in (its own status command) and reports yes/no.
- Agent turns run headless (`claude -p` stream-json, `codex app-server`);
  sessions run the interactive CLI in tmux.
- An API-key mode (Agent SDK with the operator's key) can be added later as an
  explicit choice; it is not the default.

## Amendment (2026-12-19): one mark is read
To tell whether a person trusts a folder, the node reads `hasTrustDialogAccepted` of
its projects in Claude Code's `.claude.json`, as the CLI has no command that says it.
The file holds account details too: nothing else of it is kept, logged, sent or told
in an error, and the node never writes to it. Its format is not documented as stable:
a file that cannot be read, or is not as expected, means that no folder is trusted.

## Amendment (2026-12-19): Codex runs with an API key
A ChatGPT login may not be used through `codex app-server` by a commercial product.
Agents run on Codex only with an OpenAI API key that the person keeps on their own
computer as a local secret. The node gives it to Codex and to nothing else; it never
reads, copies or uses the login of the person's own Codex.

## Why
Subscription terms allow the operator to use their own CLI on their own
computer; they do not allow a third-party service to use their login.
Review the terms again before opening to other accounts (M4).
