import { resolve } from "node:path";
import {
  AllowList,
  FolderSuggestions,
  FolderTrust,
  OutsideFoldersConsent,
  profileFolders,
  shellQuote,
  tryCanonical,
} from "@devpit/node-core";
import type { Command, CommandContext } from "../context.ts";

const USAGE =
  "Usage: devpit-node folders <list | free | auto | only | add PATH | remove PATH | suggest [allow|deny]>";
const AUTOMATIC =
  "Sessions open in any common folder of your home, with nothing to add. Not in the home folder itself, hidden folders, the system's or the node's own.";
const FREE =
  "Sessions open in any folder of this computer. Not in the whole disk or home, nor in the node's own folder. One known to keep keys or logins opens only if you add it.";

const CLIS = { claude: "Claude Code", codex: "Codex" };

/** The folders already used in the CLIs, and whether the web may be told those that are not open. */
async function suggest(choice: string | undefined, ctx: CommandContext): Promise<number> {
  const consent = new OutsideFoldersConsent(ctx.paths.folderSuggestions);
  if (choice) await consent.set(choice === "allow");
  const told = await consent.allowed();
  if (choice) {
    ctx.out(
      told
        ? "The web is told the paths of the folders you use that agents may not open. It still cannot open them."
        : "The web is told how many folders you use that agents may not open, never which.",
    );
    return 0;
  }
  const list = new AllowList(ctx.paths.allowlist, ctx.paths.home, ctx.env.HOME, undefined, () =>
    profileFolders(ctx.paths.config, ctx.env),
  );
  await list.load();
  const { folders, partial } = await new FolderSuggestions({
    paths: ctx.paths,
    env: ctx.env,
  }).find();
  const is = (allowed: boolean) => folders.filter(({ path }) => list.check(path).ok === allowed);
  const [open, outside] = [is(true), is(false)];
  const say = (all: typeof folders) => {
    for (const { path, sources, usedAt } of all)
      ctx.out(`${path}  (${sources.map((s) => CLIS[s]).join(", ")}, ${usedAt.slice(0, 10)})`);
  };
  ctx.out("Folders you use that agents may open:");
  say(open);
  if (!open.length) ctx.out("(none)");
  // What a session prints goes to the web: there, what the web may not be told is only counted.
  if (outside.length && ctx.env.DEVPIT_SESSION_ID && !told)
    ctx.out(`And ${outside.length} outside the folders agents may open.`);
  else if (outside.length) {
    ctx.out("Outside the folders agents may open (to open one: devpit-node folders add PATH):");
    say(outside);
    ctx.out(
      told
        ? "The web is told these paths. To send only how many: devpit-node folders suggest deny"
        : "The web is told how many these are, not which. To show them there: devpit-node folders suggest allow",
    );
  }
  if (partial) ctx.out("There may be more: the search stops at a limit.");
  return 0;
}

/** Where sessions open here: by itself, or only in the folders a person lists. */
export const foldersCommand: Command = async (args, ctx) => {
  const [action, folder, ...rest] = args;
  const list = new AllowList(ctx.paths.allowlist, ctx.paths.home);
  await list.load();
  // What opens more is for the person at this computer, not for what runs in a session.
  const opens = action === "add" || action === "auto" || action === "free";
  if (ctx.env.DEVPIT_SESSION_ID && (opens || (action === "suggest" && folder === "allow"))) {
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
      ctx.out(list.free ? FREE : AUTOMATIC);
      if (list.listed().length) ctx.out("And in these, which you listed:");
      for (const f of list.listed()) ctx.out(f);
      return 0;
    }
    case "free": {
      await list.setMode("free");
      ctx.out(FREE);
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
      const logins = list.keepsLogins(folder);
      const result = await list.add(folder);
      if (!result.ok) {
        ctx.err(result.reason);
        return 1;
      }
      ctx.out(`Allowed: ${result.path}`);
      if (logins)
        ctx.err(
          `Careful: this folder is known to keep keys or logins, and agents may now read and change them. To undo: devpit-node folders remove ${shellQuote(result.path)}`,
        );
      ctx.out("Sessions in it load its own settings, hooks and MCP servers.");
      if (list.automatic)
        ctx.out(
          "Your common folders stay open too. For only those you list: devpit-node folders only",
        );
      return 0;
    }
    case "suggest": {
      if (rest.length || (folder && folder !== "allow" && folder !== "deny")) break;
      return suggest(folder, ctx);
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
