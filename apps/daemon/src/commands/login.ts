import { parseArgs } from "node:util";
import { claudeMissing, detect, runnable } from "@devpit/node-core";
import type { Command } from "../context.ts";

/**
 * Starts Claude Code's own login, where the person types what it asks: the node
 * sees none of it. `--check` only says, by its exit, whether it is logged in.
 */
export const loginCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({ args, options: { check: { type: "boolean", default: false } } });
  const named = ctx.config.claude;
  const { clis } = await detect({ env: ctx.env, ...(named ? { claudeBin: named } : {}) });
  const claude = clis.find((c) => c.name === "claude");
  if (claude?.loggedIn) return 0;
  if (values.check) return 1;
  if (!claude?.path) {
    ctx.err(claudeMissing("this computer", ctx.env));
    return 1;
  }
  const env = {
    ...ctx.env,
    ...(ctx.config.claudeConfigDir ? { CLAUDE_CONFIG_DIR: ctx.config.claudeConfigDir } : {}),
  };
  return Bun.spawn(runnable([claude.path, "auth", "login"], env), {
    env,
    stdio: ["inherit", "inherit", "inherit"],
  }).exited;
};
