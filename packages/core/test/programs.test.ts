import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

/**
 * What may be started other than by `runnable`, each by its full path or on a system
 * that looks in no working folder. A new one belongs here only if so.
 */
const KNOWN: Record<string, string[]> = {
  // Unix alone.
  "packages/core/src/processes.ts": [
    "PS",
    '["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"]',
    '["/bin/ps", "-o", "ucomm=", "-p", `${pid}`]',
  ],
  "apps/daemon/src/main.ts": ['["/bin/bash", "--noprofile", "--norc", ...rest]'],
  "packages/core/src/people/probe.ts": ["[attempts.windows]"],
  "apps/daemon/src/commands/team.ts": ["cmd"],
  // The node itself, or a file it has just written.
  "packages/core/src/supervisor.ts": ["[executable]"],
  "packages/core/src/sessions/hosted.ts": ["this.command"],
  "apps/daemon/src/windows-service.ts": ["[program, ...args]", "service.command"],
  "apps/daemon/src/auto-update.ts": ['command("--auto")', 'command("--auto", "--ready", version)'],
  // What `programPath` told.
  "packages/core/src/git-places.ts": [
    '[program, "config", "--file", real, "--no-includes", "-z", "--list"]',
    '[program, "--no-pager", "-c", "core.fsmonitor=false", "ls-files", "--stage", "-z"]',
  ],
  "packages/core/src/sessions/git-programs.ts": [
    "[program, ...QUIET, ...args]",
    '[program, ...QUIET, "config", "--show-scope", "-z", "--list"]',
  ],
  // Of Windows' own folder, or what opens a link elsewhere.
  "apps/daemon/src/commands/screen.ts": ["[explorer(ctx), url]", "[bin, url]"],
  "apps/daemon/src/screen/server.ts": ['[join(system, "explorer.exe"), shortcut]'],
};

/** What each call that starts a program is given to start. */
function started(source: string): string[] {
  return [...source.matchAll(/\bBun\.spawn(?:Sync)?\(\s*/g)].map(({ index, 0: call }) => {
    const from = index + call.length;
    let deep = 0;
    for (let at = from; at < source.length; at++) {
      const c = source[at] ?? "";
      if ("([{".includes(c)) deep++;
      else if (")]}".includes(c) && --deep < 0) return source.slice(from, at).trim();
      else if (c === "," && !deep) return source.slice(from, at).trim();
    }
    return source.slice(from);
  });
}

test("abuse case: every program the node starts is named by its full path on Windows", async () => {
  const odd: string[] = [];
  const found: Record<string, string[]> = {};
  for (const path of new Bun.Glob("{packages,apps}/*/src/**/*.ts").scanSync(ROOT)) {
    const file = path.replaceAll("\\", "/");
    // Not on Windows.
    if (file.startsWith("apps/desktop/")) continue;
    const source = readFileSync(join(ROOT, path), "utf8");
    if (/child_process|\bBun\.\$|import \{[^}]*\bspawn(?:Sync)?\b[^}]*\} from "bun"/.test(source))
      odd.push(file);
    const rest = started(source).filter((what) => !what.startsWith("runnable("));
    if (rest.length) found[file] = rest;
  }
  expect(odd).toEqual([]);
  expect(found).toEqual(KNOWN);
});
