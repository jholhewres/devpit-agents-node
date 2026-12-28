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

## Amendment (2026-12-28): one mark is written
Claude Code shows its security notes once per account, before it takes any text, and that holds a
session nobody looks at. When the person reads them on the node's own page and says so, the node sets
`hasCompletedOnboarding` in that account's `.claude.json`: this mark only, only on that click, and
never by a word of the cloud. The rest of the file stays as it was. A link, a file that cannot be
read, or one that changed meanwhile is left alone, and the CLI shows its own screens.

## Amendment (2026-12-28): whose login each use takes
- **Sessions in the terminal** open the official CLI as the person would, with the login it already
  has, whichever that is. The node does not log in for the person, nor reads, copies or keeps the
  login. With none, it opens the CLI's own login, in the browser.
- **Agents' turns, scheduled work and NanoBots on Codex** keep to an OpenAI API key, until OpenAI
  says in writing that a product such as this one may use a ChatGPT login for them.
- **Agents on OpenCode** may use a provider's login only where its terms allow it and the node can
  use it without opening the person's conversations. Until then, a key.
- The node asks each CLI whether there is a login with its own status command (`codex login status`,
  `opencode auth list`), keeps the yes or no, and drops the rest of what it says.

Sessions on Codex and OpenCode are decided here and not built yet: ADR-0013 says what is missing.

## Why
Subscription terms allow the operator to use their own CLI on their own
computer; they do not allow a third-party service to use their login.
Review the terms again before opening to other accounts (M4).
