import { rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { writePrivateFile } from "@devpit/node-core";
import type { Command, CommandContext } from "../context.ts";
import { OPEN_MS, type Screen, type ScreenOptions, startScreen } from "../screen/server.ts";

/** What the desktop app, which reads this program's output, starts the node on. */
export const ASKED_TO_START = "The page asks to start the node.";
/** What has it opened again: the page is of the version it was started from. */
export const OUTDATED = "The page is of a version no longer in use.";

/** Windows' own, which opens a file as a double click does. */
const explorer = (ctx: CommandContext) =>
  join(ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT ?? "C:\\Windows", "explorer.exe");

/** Opens a link with the desktop's own browser; false where there is none to ask. */
export function openLink(ctx: CommandContext, url: string): boolean {
  if (process.platform === "win32") {
    // Opens a file with what the account opens it with: here always the page's own.
    Bun.spawn([explorer(ctx), url], { stdio: ["ignore", "ignore", "ignore"] }).unref();
    return true;
  }
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const bin = Bun.which(opener, { PATH: ctx.env.PATH ?? "" });
  if (!bin) return false;
  Bun.spawn([bin, url], { env: ctx.env, stdio: ["ignore", "ignore", "ignore"] }).unref();
  return true;
}

/**
 * Opens the page in the browser; `forget` takes away what that left. Every
 * account here can read a program's arguments. On Linux the page sees whose
 * connection it has; where it cannot, the link goes in a file only this
 * account reads.
 */
async function openPage(
  ctx: CommandContext,
  screen: Screen,
): Promise<{ opened: boolean; forget: () => Promise<void> }> {
  const link = screen.openLink();
  if (process.platform === "linux") return { opened: openLink(ctx, link), forget: async () => {} };
  const file = join(ctx.paths.home, "open.html");
  const page = `<!doctype html><meta http-equiv="refresh" content="0;url=${link}"><a href="${link}">devpit-node</a>\n`;
  await writePrivateFile(file, page);
  const forget = () => rm(file, { force: true });
  setTimeout(() => void forget().catch(() => {}), OPEN_MS).unref();
  return { opened: openLink(ctx, file), forget };
}

/** Serves the local page until Ctrl-C, or until nobody uses it. */
export async function serveScreen(
  ctx: CommandContext,
  options: { port?: number | undefined; open: boolean } & Omit<ScreenOptions, "port">,
  started?: (screen: Screen) => void,
): Promise<number> {
  const { port, open, ...rest } = options;
  // Under sudo the browser, or the ssh tunnel to it, belongs to who ran sudo.
  const sudo = Number(ctx.env.SUDO_UID);
  const screen = startScreen(ctx, {
    log: ctx.err,
    ...rest,
    ...(port !== undefined ? { port } : {}),
    ...(Number.isInteger(sudo) && sudo > 0 ? { alsoUids: [sudo] } : {}),
  });
  const stop = () => screen.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  ctx.out(`This node's page, for this computer only: ${screen.url}`);
  ctx.out("It closes with Ctrl-C, or 15 minutes after you leave it.");
  const page = open ? await openPage(ctx, screen) : undefined;
  if (page && !page.opened) ctx.err("No browser to open here: use the link.");
  started?.(screen);
  await screen.closed;
  await page?.forget();
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  return 0;
}

export function portOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Not a port: --port N");
  return port;
}

export const screenCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({
    args,
    options: { port: { type: "string" }, open: { type: "boolean", default: false } },
  });
  return serveScreen(ctx, {
    port: portOf(values.port),
    open: values.open,
    // For who started it, the desktop app among them: a page may not open a browser by itself.
    onCode: (code, uri) => ctx.out(`To pair, approve the code ${code} at ${uri}`),
    ...(ctx.env.DEVPIT_IN_APP
      ? {
          onStart: () => ctx.out(ASKED_TO_START),
          onOutdated: () => ctx.out(OUTDATED),
          app: ctx.env.DEVPIT_IN_APP,
        }
      : {}),
  });
};
