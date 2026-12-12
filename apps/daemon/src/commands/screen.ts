import { parseArgs } from "node:util";
import type { Command, CommandContext } from "../context.ts";
import { type Screen, type ScreenOptions, startScreen } from "../screen/server.ts";

/** Opens a link with the desktop's own browser; false where there is none to ask. */
function openLink(ctx: CommandContext, url: string): boolean {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const bin = Bun.which(opener, { PATH: ctx.env.PATH ?? "" });
  if (!bin) return false;
  Bun.spawn([bin, url], { env: ctx.env, stdio: ["ignore", "ignore", "ignore"] }).unref();
  return true;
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
  // Not the link above: every account here can read a program's arguments.
  if (open && !openLink(ctx, screen.openLink())) ctx.err("No browser to open here: use the link.");
  started?.(screen);
  await screen.closed;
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
  return serveScreen(ctx, { port: portOf(values.port), open: values.open });
};
