import { afterAll } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Loaded once, before the tests: the tmux servers the suite starts keep their
 * sockets in a folder of its own. tmux leaves the socket of each server it ends
 * behind, and a test that fails may leave its server too: both go here, and
 * so does what a run that was killed left.
 */
const PREFIX = "dpn-tmux-";

function remove(folder: string): void {
  // With --rerun-each, each run ends here.
  if (!existsSync(folder)) return;
  for (const uid of readdirSync(folder))
    for (const socket of readdirSync(join(folder, uid)))
      Bun.spawnSync(["tmux", "-S", join(folder, uid, socket), "kill-server"], {
        // A tmux client hands its environment to the server it finds there.
        env: { PATH: process.env.PATH },
        stdout: "ignore",
        stderr: "ignore",
        timeout: 5000,
        killSignal: "SIGKILL",
      });
  rmSync(folder, { recursive: true, force: true });
}

type Options = { env?: Record<string, string | undefined> };

/** `run`, whose children always know where the suite's tmux sockets are. */
function inOwnFolder<T>(run: T): T {
  const start = run as (...args: unknown[]) => unknown;
  return ((first: unknown, second: Options = {}) => {
    const options = Array.isArray(first) ? second : (first as Options);
    const known = { ...options, env: { ...(options.env ?? process.env), TMUX_TMPDIR: own } };
    return Array.isArray(first) ? start(first, known) : start(known);
  }) as T;
}

/** Whether a folder in the shared temporary one is this account's, and no other's to write in. */
function ours(folder: string): boolean {
  const is = lstatSync(folder, { throwIfNoEntry: false });
  return is?.isDirectory() === true && is.uid === process.getuid?.() && (is.mode & 0o077) === 0;
}

const own = mkdtempSync(join(tmpdir(), `${PREFIX}${process.pid}-`));
for (const name of readdirSync(tmpdir())) {
  const pid = Number(
    name.startsWith(PREFIX) ? name.slice(PREFIX.length).split("-")[0] : Number.NaN,
  );
  if (!Number.isInteger(pid) || !ours(join(tmpdir(), name))) continue;
  try {
    process.kill(pid, 0);
  } catch {
    // Another account's, or going away at this moment.
    try {
      remove(join(tmpdir(), name));
    } catch {}
  }
}
process.env.TMUX_TMPDIR = own;
// A suite run from a tmux pane would otherwise look at that pane's server.
delete process.env.TMUX;
// Bun gives a child the environment Bun started with, or the one the test names: neither has it.
const { spawn, spawnSync } = Bun;
Object.assign(Bun, { spawn: inOwnFolder(spawn), spawnSync: inOwnFolder(spawnSync) });

afterAll(() => remove(own));
