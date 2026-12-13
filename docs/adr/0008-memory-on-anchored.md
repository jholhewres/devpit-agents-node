# ADR-0008: Short- and long-term memory built on Anchored

Status: Superseded (2026-12-13). The agents' memory is kept by the devpit Agents
cloud (its ADR-0015): since 0.3.4 the node forwards the `memory_*` tools, and
since 0.3.6 it runs no Anchored and keeps no memory of its own. Kept for the
record.

## Context
The main assistant, the agents and the sessions need memory: what is going on
now (short term) and what was learned, decided and preferred (long term).
Anchored (`github.com/jholhewres/anchored`, MIT, the operator's own project) is
a local memory engine for coding agents: one Go binary, SQLite + FTS5, local
ONNX embeddings, hybrid search, categories (fact, preference, decision, event,
learning, plan, summary), scopes, a knowledge graph, consolidation ("dream"),
a context store with a working set and budget, and remote sync.

## Decision
- **Engine on the node.** The node installs and runs its own Anchored instance
  as a sidecar, with its own data dir (`~/.devpit-node/memory/`), apart from any
  personal `~/.anchored` the operator has. Embeddings are computed locally.
- **The cloud is the account's Anchored remote.** Memories sync between the
  operator's nodes and show in the web (read, edit, forget). One remote project
  per account; the cloud hosts the Anchored remote service next to the API.
  Because the remote is the operator's own account, the sync filter also lets
  operator-scoped memories through (preferences included); secrets and local
  paths stay blocked.
- **Agents reach memory only through the devpit Agents MCP** (`memory_*` tools),
  which proxies to the local Anchored and enforces the scope of the calling
  process. No process gets a raw Anchored MCP.
- **Scopes**
  | Scope | Holds | Read by | Written by |
  |---|---|---|---|
  | operator | who the operator is, preferences, standing rules | everyone | main assistant |
  | agent | the agent's own knowledge and style | that agent | that agent |
  | project (a folder/repository) | decisions, conventions, learnings, architecture | technical agents and sessions in it | same |
  | task | short-term working set of one task | the processes in the task | same |
- **Short term:** the cloud keeps the conversation and the task; the node keeps
  the task's working set in Anchored's context store. At each turn the node
  assembles the context within a budget: recent turns, the task's working set,
  and long-term memories found by hybrid search on the input.
- **Long term:** processes save through `memory_save` with a category; a
  finished task's report is saved as a summary in the project or agent scope;
  Anchored's consolidation runs on the node to merge and supersede.
- Sessions get Anchored's capture hooks (Claude Code hooks) wired by the node,
  so learnings are captured without relying on the prompt alone.

## Open for implementation (M2)
- Whether the cloud runs Anchored OSS as is or a remote compatible with its
  sync protocol; decided when M2 starts, after reading `anchored/docs/remotes.md`
  and `team-sync.md`.
- How Anchored is shipped with the node (downloaded on install vs. bundled).

## Ruled out
- Memory only in the cloud (Postgres + pgvector): embeddings and search would
  leave the operator's computer and duplicate what Anchored already does.
- Reusing the operator's personal `~/.anchored`: mixes product memory with
  personal tooling and breaks account isolation.
