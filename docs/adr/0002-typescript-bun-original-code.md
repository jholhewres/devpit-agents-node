# ADR-0002: TypeScript on Bun everywhere, original code

Status: Accepted (2026-12-10).

## Decision
- Cloud, web, protocol and node are TypeScript on Bun. The node ships as a
  single binary from `bun build --compile`.
- Code is written for this product. Code from other projects is never
  copied; an idea may be adapted when it fits, rewritten to this design and
  its names.

## Ruled out
- Rust: too slow to build features in for this team.
- Laravel Go: beta, a third language, and does not cover the hard parts
  (tmux, CLI drivers, MCP).
- Forking an existing project: carries features this product does not need,
  and its upstream.
