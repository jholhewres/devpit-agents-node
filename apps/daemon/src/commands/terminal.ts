import { TerminalInputConsent } from "@devpit/node-core";
import type { Command } from "../context.ts";

const USAGE = "Usage: devpit-node terminal input [allow|deny]";

/** Whether the web may type into the live terminal of this node's sessions. */
export const terminalCommand: Command = async (args, ctx) => {
  const [what, choice, ...rest] = args;
  if (what !== "input" || rest.length || (choice && choice !== "allow" && choice !== "deny")) {
    ctx.err(USAGE);
    return 2;
  }
  const consent = new TerminalInputConsent(ctx.paths.terminal);
  if (choice) await consent.set(choice === "allow");
  ctx.out(
    (await consent.allowed())
      ? "The web may type into the live terminal of this node's sessions."
      : "The web may watch, but not type into, the live terminal of this node's sessions. To let it type: devpit-node terminal input allow",
  );
  return 0;
};
