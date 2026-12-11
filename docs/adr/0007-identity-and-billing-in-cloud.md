# ADR-0007: Accounts and sign-in from the devpit.app database

Status: Accepted (2026-12-11). Replaces the earlier "own sign-in" proposal.

## Context
devpit.app (Rust, sqlx + Postgres) already has
accounts and sign-in:
- `accounts` (text `id`, `email`, `email_folded` unique, `name`,
  `password_hash` = Argon2id PHC string with the argon2 crate defaults),
- `sessions` (`fingerprint` = base64url, no padding, of SHA-256 of a 256-bit
  random token; `label`; `last_seen_at`; `expires_at`),
- `device_grants` (device-code sign-in for the desktop app), `password_resets`.
Migrations: `devpit-app/crates/db/migrations/`. Auth code:
`devpit-app/crates/auth/src/{password,token,code}.rs`, cookie in
`devpit-app/crates/api/src/cookie.rs` (HttpOnly, SameSite=Lax, host-only).

## Decision
- devpit Agents uses **the same Postgres database** as devpit.app.
- **Accounts are devpit.app's.** An operator is an `accounts` row; every devpit
  Agents table references `accounts(id)`.
- **Same sign-in scheme:** agents.devpit.app signs in with email and password
  against `accounts` (Argon2id verify of the stored PHC string) and creates a
  row in `sessions` the same way devpit.app does (random 256-bit token in an
  HttpOnly SameSite=Lax cookie, only its SHA-256 fingerprint stored, label
  "devpit Agents (web)"). Sign-up and password reset link to devpit.app.
- **Ownership of the schema:** devpit Agents owns only the Postgres schema
  `agents` and migrates only it. It never alters devpit.app's tables. A change
  needed there is a migration in `devpit-app`, done in that repository.
- **Node pairing** follows the `device_grants` pattern (short user code,
  hashed polling secret, approve in the browser) in its own table
  `agents.node_grants`, and issues a node token stored as a fingerprint in
  `agents.node_tokens`. A node token is never an account session.
- Billing stays with devpit.app (`subscriptions`) when it comes (M6).
- Shared sign-in across subdomains (one cookie for `.devpit.app`) is a later
  change in devpit-app; not needed for the MVP.

## Consequences
- Local development needs a Postgres with devpit.app's migrations applied
  (run them from `devpit-app`), plus the `agents` schema.
- Row-Level Security applies to the `agents` schema, keyed by `account_id`.
