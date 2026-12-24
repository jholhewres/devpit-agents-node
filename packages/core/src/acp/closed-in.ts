import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonical } from "../canonical.ts";
import { become, RIGHTS, seal, sealHolds } from "../sessions/seal.ts";
import { systemOpenings } from "../sessions/system.ts";

/** What the node writes for a CLI it runs closed in. */
export type CliPolicy = {
  /** The one folder it may write in: its home, its temporary files and its conversations. */
  own: string;
  /** The program it becomes. */
  program: string;
};

/**
 * Becomes a CLI that works for an agent, closed in by the kernel: it reads the system's
 * programs, reads and writes in its own folder alone, signals no other process and opens no
 * socket of this computer's files. The network stays open, as its model is there. Only
 * returns by throwing, with nothing run.
 */
export function closedCli(policyPath: string, args: string[]): never {
  const { own, program } = JSON.parse(readFileSync(policyPath, "utf8")) as CliPolicy;
  const folder = canonical(own);
  const [temp, work] = [join(folder, "tmp"), join(folder, "work")];
  for (const dir of [temp, work]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.chdir(work);
  // What it makes is this account's alone, whatever it asks for after.
  process.umask(0o077);
  seal(
    [
      ...systemOpenings(),
      { path: canonical(program), rights: RIGHTS.read },
      // What the CLI itself is told of the names it looks up.
      ...["/etc/resolv.conf", "/etc/hosts", "/etc/ssl/certs", "/etc/pki/tls/certs"].map((path) => ({
        path: canonical(path),
        rights: path.endsWith("certs") ? RIGHTS.tree : RIGHTS.read,
      })),
      // Its runtime reads its own memory's map there, in each process it starts. Of other
      // processes that shows the command line; the kernel keeps their environment and memory.
      { path: "/proc", rights: RIGHTS.tree },
      { path: "/sys/devices/system/cpu", rights: RIGHTS.tree },
      { path: folder, rights: RIGHTS.own },
    ],
    { network: true },
  );
  if (!sealHolds(dirname(policyPath), policyPath, { network: true }))
    throw new Error("the seal does not hold");
  const { HOME: _home, ...env } = process.env;
  become([program, ...args], {
    ...Object.fromEntries(
      Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== undefined),
    ),
    HOME: folder,
    TMPDIR: temp,
    PWD: work,
  });
}
