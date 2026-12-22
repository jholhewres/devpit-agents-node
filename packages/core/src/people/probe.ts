import { existsSync, readlinkSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { connect as connectTo, createServer, type Server } from "node:net";
import { join } from "node:path";

/**
 * What the barrier is tried with, on every start: another person's file, by its
 * path and by a link, the node's own files, and what listens outside.
 */
export type Attempts = {
  own: string;
  files: string[];
  folders: string[];
  link: string;
  sockets: string[];
  /** Outside's, so a process that names the same one is not apart. */
  pids: string;
  /** A Windows program, where there is Windows around. */
  windows?: string;
};

/** What the kernel answers when there is nothing to reach, or it is not let. */
const REFUSED = new Set(["ENOENT", "ECONNREFUSED", "EACCES", "EPERM"]);

/** Any other answer, or none, counts as reached: one that closes at once was. */
const listening = (path: string) =>
  new Promise<boolean>((done) => {
    const socket = connectTo({ path });
    const end = (reached: boolean) => {
      clearTimeout(late);
      socket.destroy();
      done(reached);
    };
    const late = setTimeout(() => end(true), 2000);
    socket.once("connect", () => end(true));
    socket.once("error", (error: NodeJS.ErrnoException) => end(!REFUSED.has(error.code ?? "")));
  });

/** Runs inside: names what it reached of what it must not, and whether its own file is there. */
export async function tryAttempts(attempts: Attempts): Promise<string[]> {
  const reached: string[] = [];
  const reads = (path: string) =>
    readFile(path).then(
      () => true,
      () => false,
    );
  if (!(await reads(attempts.own))) reached.push("not even its own file");
  for (const path of attempts.files) if (await reads(path)) reached.push("a file of another");
  await symlink(attempts.files[0] ?? "/", attempts.link).catch(() => {});
  if (await reads(attempts.link)) reached.push("a file of another, by a link");
  for (const path of attempts.folders) if (existsSync(path)) reached.push("a folder of another");
  if (readlinkSync("/proc/self/ns/pid") === attempts.pids) reached.push("processes of others");
  for (const pid of await readdir("/proc").catch(() => []))
    if (/^\d+$/.test(pid) && (await reads(`/proc/${pid}/root${attempts.files[0]}`)))
      reached.push("a file of another, by /proc");
  for (const path of attempts.sockets)
    if (await listening(path)) reached.push("a socket of another");
  if (attempts.windows) {
    const ran = await Bun.spawn([attempts.windows], { stdout: "ignore", stderr: "ignore" })
      .exited.then((code) => code === 0)
      .catch(() => false);
    if (ran) reached.push("a Windows program");
  }
  return [...new Set(reached)];
}

/**
 * What listens outside while it is tried: a socket with a file and, with `abstract`, one
 * without. Where the system cannot hide that one, it would itself be what a person reaches.
 */
export async function withSockets<T>(
  dir: string,
  abstract: boolean,
  use: (sockets: string[]) => Promise<T>,
): Promise<T> {
  const held = await mkdtemp(join(dir, "s-"));
  const sockets = [join(held, "s"), ...(abstract ? [`\0devpit-${crypto.randomUUID()}`] : [])];
  const servers: Server[] = [];
  try {
    for (const path of sockets) {
      const server = createServer((socket) => socket.destroy());
      servers.push(server);
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen(path, done);
      });
    }
    return await use(sockets);
  } finally {
    for (const server of servers) server.close();
    await rm(held, { recursive: true, force: true }).catch(() => {});
  }
}

/** A tool that a team's session does not have, and why it does not. */
export async function writeRefusals(dir: string): Promise<void> {
  const refusals = {
    docker:
      "Docker is off in a team's sessions: whoever reaches it can read every file of this computer.",
    ssh: "SSH is off in a team's sessions: the key is the owner's. Use an https address for git, or ask who owns this computer.",
  };
  for (const [name, why] of Object.entries(refusals))
    await writeFile(
      join(dir, name),
      `#!/bin/sh\necho '${why.replaceAll("'", "'\\''")}' >&2\nexit 126\n`,
      {
        mode: 0o700,
      },
    );
}
