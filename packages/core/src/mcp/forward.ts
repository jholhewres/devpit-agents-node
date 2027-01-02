import { PROTOCOL_MAJOR } from "@devpit/protocol";
import type { Connection } from "../connection.ts";
import { HiddenValues } from "../hide-values.ts";
import { errorOutcome, type Forward } from "./server.ts";

/** Forwards a tool call to the cloud as `tool.call` and waits for its `tool.result`. */
export function forwardThrough(
  connection: Connection,
  /** The values kept here, taken out of what is sent: a server may have repeated one. */
  kept: () => Promise<HiddenValues> = async () => new HiddenValues([]),
): Forward {
  return async ({ identity, tool, args: given, id, memory: of }, timeoutMs) => {
    // Not queued while offline: one process could otherwise crowd out the node's own messages.
    if (!connection.online) {
      return errorOutcome(
        `devpit Agents is not reachable right now, so ${tool} cannot run; try again shortly.`,
        "offline",
      );
    }
    const hidden = await kept();
    const args = hidden.deep(given) as typeof given;
    const memory = hidden.deep(of) as typeof of;
    const caller = {
      category: identity.category,
      ...(identity.agentId ? { agentId: identity.agentId } : {}),
      ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
      ...(identity.taskId ? { taskId: identity.taskId } : {}),
      ...(identity.turnId ? { turnId: identity.turnId } : {}),
    };
    let answer: Awaited<ReturnType<Connection["request"]>>;
    try {
      answer = await connection.request(
        {
          v: PROTOCOL_MAJOR,
          type: "tool.call",
          ...(id ? { id } : {}),
          process: caller,
          tool,
          args,
          ...(memory ? { memory } : {}),
        },
        timeoutMs,
      );
    } catch (error) {
      const reason = (error as Error).message;
      if (reason === "too_large") {
        return errorOutcome(
          `The ${tool} call is too large to send; make its arguments smaller.`,
          "too_large",
        );
      }
      if (reason === "timeout") {
        return errorOutcome(
          `devpit Agents did not answer ${tool} in time. The outcome is unknown. Check current state before repeating any action.`,
          "timeout",
        );
      }
      return errorOutcome(
        `The connection closed before ${tool} answered. Check current state before repeating any action.`,
        "offline",
      );
    }
    if (answer.type !== "tool.result")
      return errorOutcome(`Unexpected answer to ${tool}.`, "invalid_answer");
    return {
      ok: answer.ok,
      content: answer.content,
      data: answer.data,
      ...(answer.error ? { error: answer.error } : {}),
    };
  };
}
