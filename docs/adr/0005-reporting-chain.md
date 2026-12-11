# ADR-0005: Every task reports back up its chain, enforced by the cloud

Status: Accepted (2026-12-10).

## Context
The operator asks the main assistant; it delegates to a technical agent; the
agent opens a session. When the session finishes, the result must come back
to the agent, the agent must report to the assistant, and the assistant must
answer on the channel the request came from. Prompts alone do not guarantee it.

## Decision
- A task row carries `origin_channel`, `parent_task_id`, `owner_kind`
  (agent | session), `owner_id`, `status`.
- Session: `report(status, summary)` closes its part. A session that stops or
  exits without reporting gets an automatic report built from the node's
  `session.ended` (screen tail, exit state), marked `auto`.
- A report schedules a turn for the owner one level up.
- Agent: a turn that handled a report must call `report_up`. If it ends
  without one, the cloud sends the turn's final text up, marked `auto`.
- Main assistant: answers with `reply`; if its turn ends without one, its final
  text goes to the task's origin channel.
- When the operator talks to an agent directly, that agent's chat is the origin
  channel and the chain stops there.
