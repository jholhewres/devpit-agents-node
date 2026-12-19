import { resolve } from "node:path";
import { AllowList, FolderTrust, tryCanonical } from "@devpit/node-core";
import type { Command } from "../context.ts";

const USAGE = "Usage: devpit-node folders <list | auto | only | add PATH | remove PATH>";
const AUTOMATIC =
  "Sessions open in any common folder of your home, with nothing to add. Not in the home folder itself, hidden folders, the system's or the node's own.";

/** Where sessions open here: by itself, or only in the folders a person lists. */
export const foldersCommand: Command = async (args, ctx) => {
  const [action, folder] = args;
  const list = new AllowList(ctx.paths.allowlist, ctx.paths.home);
  await list.load();
  // What opens more is for the person at this computer, not for what runs in a session.
  if (ctx.env.DEVPIT_SESSION_ID && (action === "add" || action === "auto")) {
    ctx.err("Run this in a terminal of your own, not in a session.");
    return 1;
  }
  const only = () => {
    ctx.out("Sessions open only in these folders, and in those inside them:");
    for (const f of list.listed()) ctx.out(f);
    if (!list.listed().length) ctx.out("(none yet: no session can open)");
  };
  switch (action) {
    case undefined:
    case "list": {
      if (!list.automatic) {
        if (list.listed().length) for (const f of list.listed()) ctx.out(f);
        else ctx.out("No folder is open. For your common folders: `devpit-node folders auto`.");
        return 0;
      }
      ctx.out(AUTOMATIC);
      if (list.listed().length) ctx.out("And in these, which you listed:");
      for (const f of list.listed()) ctx.out(f);
      return 0;
    }
    case "auto": {
      await list.setAutomatic(true);
      ctx.out(AUTOMATIC);
      return 0;
    }
    case "only": {
      await list.setAutomatic(false);
      only();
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
      ctx.out("Sessions in it load its own settings, hooks and MCP servers.");
      if (list.automatic)
        ctx.out(
          "Your common folders stay open too. For only those you list: devpit-node folders only",
        );
      return 0;
    }
    case "remove":
    case "rm": {
      if (!folder) break;
      const removed = await list.remove(folder);
      if (removed)
        await new FolderTrust(ctx.paths.trustedFolders).distrust(
          tryCanonical(folder) ?? resolve(folder),
        );
      if (removed) ctx.out(`Removed: ${folder}`);
      // Said, not left to be found out: it is open with or without the list.
      if (list.automatic && list.check(resolve(folder)).ok) {
        ctx.err(
          `${folder} is still open, as your common folders are. For only those you list: devpit-node folders only`,
        );
        return 1;
      }
      if (!removed) ctx.err(`Not in the allow-list: ${folder}`);
      return removed ? 0 : 1;
    }
  }
  ctx.err(USAGE);
  return 2;
};
