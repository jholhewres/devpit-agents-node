import { PROTOCOL_MAJOR } from "@devpit/protocol";
import type { Connection } from "../connection.ts";
import { errorOutcome, type Forward } from "./server.ts";

/** Forwards a tool call to the cloud as `tool.call` and waits for its `tool.result`. */
export function forwardThrough(connection: Connection): Forward {
  return async ({ identity, tool, args }, timeoutMs) => {
    const process = {
      category: identity.category,
      ...(identity.agentId ? { agentId: identity.agentId } : {}),
      ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
      ...(identity.taskId ? { taskId: identity.taskId } : {}),
      ...(identity.turnId ? { turnId: identity.turnId } : {}),
    };
    let answer: Awaited<ReturnType<Connection["request"]>>;
    try {
      answer = await connection.request(
        { v: PROTOCOL_MAJOR, type: "tool.call", process, tool, args },
        timeoutMs,
      );
    } catch {
      return errorOutcome(`devpit Agents did not answer ${tool} in time; try again.`, "timeout");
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
