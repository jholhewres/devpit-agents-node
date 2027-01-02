import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandContext } from "./context.ts";

/** Where the desktop app for Linux puts its own entry, which opens the same page. */
const APP_ENTRIES = ["/usr/share/applications", "/usr/local/share/applications"];

type Where = { platform: NodeJS.Platform; home: string };
const here = ({ env }: CommandContext): Where => ({
  platform: process.platform,
  home: env.HOME ?? "",
});

const sh = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;
/** As the desktop entry format quotes one argument of `Exec`, before its strings' own escapes. */
const quoted = (arg: string) => `"${arg.replace(/(["`$\\])/g, "\\$1").replaceAll("%", "%%")}"`;

/** What opens the node's page with a click, as the system keeps such things. */
function filesOf({ platform, home }: Where, command: string[]) {
  const name = "devpit Agents";
  if (platform === "darwin") {
    const root = join(home, "Applications", `${name}.app`);
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>${name}</string>
<key>CFBundleIdentifier</key><string>app.devpit.agents.node.page</string>
<key>CFBundleExecutable</key><string>open</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
`;
    return {
      root,
      files: [
        { path: join(root, "Contents", "Info.plist"), text: plist, mode: 0o644 },
        {
          path: join(root, "Contents", "MacOS", "open"),
          text: `#!/bin/sh\nexec ${command.map(sh).join(" ")} >/dev/null 2>&1\n`,
          mode: 0o755,
        },
      ],
    };
  }
  const root = join(home, ".local", "share", "applications", "devpit-agents-node.desktop");
  const text = `[Desktop Entry]\nType=Application\nName=${name}\nExec=${command.map(quoted).join(" ").replaceAll("\\", "\\\\")}\nTerminal=false\nCategories=Utility;\n`;
  return { root, files: [{ path: root, text, mode: 0o644 }] };
}

/**
 * Puts "devpit Agents" among this account's programs, so that the page opens with a click where
 * there is no app: what only the person can do is never a command. Windows has the installer's.
 */
export async function putLauncher(
  ctx: CommandContext,
  command: string[],
  where = here(ctx),
  entries = APP_ENTRIES,
): Promise<void> {
  const { platform, home } = where;
  if (!home || ctx.nodeEnv !== "prod" || (platform !== "darwin" && platform !== "linux")) return;
  if (platform === "linux" && entries.some((dir) => existsSync(join(dir, "devpit-agents.desktop"))))
    return takeLauncher(ctx, where);
  for (const { path, text, mode } of filesOf(where, command).files) {
    if ((await readFile(path, "utf8").catch(() => undefined)) === text) continue;
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text, { mode });
    await chmod(path, mode);
  }
}

export async function takeLauncher(ctx: CommandContext, where = here(ctx)): Promise<void> {
  const { platform, home } = where;
  if (!home || ctx.nodeEnv !== "prod" || (platform !== "darwin" && platform !== "linux")) return;
  await rm(filesOf(where, []).root, { recursive: true, force: true });
}
