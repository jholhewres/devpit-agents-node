import { SettingSources, sourceChoice } from "@devpit/node-core";
import type { Command } from "../context.ts";

const USAGE = "Usage: devpit-node settings sources [user|all]";

/** Which of the CLI's own settings this node's sessions and turns load. */
export const settingsCommand: Command = async (args, ctx) => {
  const [what, choice, ...rest] = args;
  const parsed = choice === undefined ? undefined : sourceChoice.safeParse(choice);
  if (what !== "sources" || rest.length || (parsed && !parsed.success)) {
    ctx.err(USAGE);
    return 2;
  }
  const store = new SettingSources(ctx.paths.sources);
  if (parsed?.success) await store.set(parsed.data);
  ctx.out(
    (await store.get()) === "all"
      ? "Sessions and turns load the CLI's user settings and the folder's project and local settings."
      : "Sessions and turns load only the CLI's user settings, never the folder's.",
  );
  return 0;
};
