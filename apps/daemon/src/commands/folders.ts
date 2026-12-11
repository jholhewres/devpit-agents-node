import { AllowList } from "@devpit/node-core";
import type { Command } from "../context.ts";

const USAGE = "Usage: devpit-node folders <list | add PATH | remove PATH>";

export const foldersCommand: Command = async (args, ctx) => {
  const [action, folder] = args;
  const list = new AllowList(ctx.paths.allowlist, ctx.paths.home);
  await list.load();
  switch (action) {
    case undefined:
    case "list": {
      const folders = list.list();
      if (!folders.length)
        ctx.out("No folders allowed yet. Add one with `devpit-node folders add PATH`.");
      for (const f of folders) ctx.out(f);
      return 0;
    }
    case "add": {
      if (!folder) break;
      const result = await list.add(folder);
      if (!result.ok) {
        ctx.err(result.reason);
        return 1;
      }
      ctx.out(`Allowed: ${result.path}`);
      return 0;
    }
    case "remove":
    case "rm": {
      if (!folder) break;
      if (!(await list.remove(folder))) {
        ctx.err(`Not in the allow-list: ${folder}`);
        return 1;
      }
      ctx.out(`Removed: ${folder}`);
      return 0;
    }
  }
  ctx.err(USAGE);
  return 2;
};
