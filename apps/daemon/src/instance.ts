import { createHash } from "node:crypto";
import { lstat, unlink } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { holdName } from "@devpit/node-core";

/** Unix socket paths are capped near 108 bytes; past this, the pid check stands in. */
const MAX_SOCKET_PATH = 100;

/** The socket a running node listens on, inside its private home; undefined when the path is too long. */
export function instanceSocket(home: string): string | undefined {
  const path = join(home, "node.sock");
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH ? path : undefined;
}

/** Whether a live node listens on this socket. */
export function instanceAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    // A reset means a listener accepted; a dead node's socket refuses, a missing one is ENOENT.
    socket.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ECONNRESET" || error.code === "EPIPE"),
    );
  });
}

/** What a running node could not do, as codes `status` has the words for. */
export const PROBLEMS = ["turns_not_recorded"] as const;
export type Problem = (typeof PROBLEMS)[number];
/** Told beside them by a node that has nothing to do, which an update waits for. */
export const IDLE = "idle";
/** The node the desktop app runs: its process, and the folder it is installed in. */
export type AppNode = { pid: number; root: string };
export type Told = { problems: Problem[]; idle: boolean; app?: AppNode };
/** How long `status` waits for a node to say; one of an older version never does. */
const TELL_MS = 500;
const MAX_TOLD = 4096;

/**
 * What the node on this socket says of itself; undefined when none listens.
 * Asked there and not read from a file: on a full disk the node writes none.
 */
export function askInstance(path: string): Promise<Told | undefined> {
  return new Promise((resolve) => {
    let told = "";
    let alive = false;
    const socket = connect(path);
    const done = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(alive ? toldIn(told) : undefined);
    };
    const timer = setTimeout(done, TELL_MS);
    socket.once("connect", () => {
      alive = true;
    });
    socket.on("data", (chunk) => {
      told += chunk.toString();
      if (told.length > MAX_TOLD || told.includes("\n")) done();
    });
    socket.once("end", done);
    socket.once("error", (error: NodeJS.ErrnoException) => {
      alive ||= error.code === "ECONNRESET" || error.code === "EPIPE";
      done();
    });
  });
}

function toldIn(told: string): Told {
  let said: unknown;
  try {
    said = JSON.parse(told);
  } catch {
    // Cut short, or a version that says nothing.
  }
  const codes: unknown[] = Array.isArray(said) ? said : [];
  return {
    problems: PROBLEMS.filter((p) => codes.includes(p)),
    idle: codes.includes(IDLE),
    ...appIn(codes),
  };
}

/** As an older `status` takes it: one more code it does not know. */
const appCode = ({ pid, root }: AppNode) => `app:${pid}:${root}`;

function appIn(codes: unknown[]): { app?: AppNode } {
  const found = codes.map((c) => (typeof c === "string" ? /^app:(\d+):(.+)$/s.exec(c) : null));
  const [, pid, root] = found.find(Boolean) ?? [];
  // Never a group of processes, nor the system's first.
  return root && Number(pid) > 1 ? { app: { pid: Number(pid), root } } : {};
}

function listen(
  path: string,
  tell: () => readonly string[],
): Promise<{ server: Server } | { error: NodeJS.ErrnoException }> {
  return new Promise((resolve) => {
    // Nothing is read: a connection shows the node is alive, and is told what is wrong with it.
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.setTimeout(1000, () => socket.destroy());
      socket.end(`${JSON.stringify(tell())}\n`);
    });
    server.once("error", (error) => resolve({ error: error as NodeJS.ErrnoException }));
    server.listen(path, () => resolve({ server }));
  });
}

/** How long a start that took a dead node's place waits to see that it keeps it. */
const SETTLE_MS = 100;

/** Which file is at a path, as no other that took its place is; undefined without one. */
const fileAt = (path: string): Promise<string | undefined> =>
  lstat(path, { bigint: true }).then(
    ({ ino, ctimeNs }) => `${ino} ${ctimeNs}`,
    () => undefined,
  );

export type Instance = {
  release(): Promise<void>;
  /** Where what is wrong is asked, at each connection. */
  tells: (problems: () => readonly string[]) => void;
};

/**
 * Holds the node home for one `run`. The kernel drops the listener when the
 * process ends, however it ends, so a stale state file or a reused pid never
 * blocks the next start. "held" when a live node already listens.
 */
export async function holdInstance(
  home: string,
  app?: AppNode,
): Promise<Instance | "held" | "unsupported"> {
  const path = instanceSocket(home);
  if (!path) return "unsupported";
  let problems: () => readonly string[] = () => [];
  const tell = () => [...problems(), ...(app ? [appCode(app)] : [])];
  let letGo: (() => void) | undefined;
  if (process.platform === "win32") {
    // There a dead node's socket may still answer, held open by what it started: a name tells instead.
    const id = createHash("sha256").update(home.toLowerCase()).digest("hex").slice(0, 32);
    letGo = holdName(`devpit-node-${id}`);
    if (!letGo) return "held";
    await unlink(path).catch(() => {});
  }
  let bound = await listen(path, tell);
  if (!letGo && "error" in bound && bound.error.code === "EADDRINUSE") {
    const dead = await fileAt(path);
    if (await instanceAlive(path)) return "held";
    // Left by a node that died: nobody listens on it, unless another start just put its own there.
    if ((await fileAt(path)) === dead) await unlink(path).catch(() => {});
    bound = await listen(path, tell);
    if ("error" in bound && bound.error.code === "EADDRINUSE") return "held";
    // Two starts may both have found it dead, and the second taken away what the first had put.
    const own = "server" in bound && (await fileAt(path));
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    if ("server" in bound && (!own || (await fileAt(path)) !== own)) {
      // Closing would take away the other's file: the process ends with this one instead.
      bound.server.unref();
      return "held";
    }
  }
  if ("error" in bound) throw new Error(`Cannot hold ${path}: ${bound.error.message}`);
  const { server } = bound;
  server.unref();
  return {
    tells: (ask) => {
      problems = ask;
    },
    release: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(path).catch(() => {});
      letGo?.();
    },
  };
}
