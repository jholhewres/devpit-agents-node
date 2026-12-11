import { unlink } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";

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

function listen(path: string): Promise<{ server: Server } | { error: NodeJS.ErrnoException }> {
  return new Promise((resolve) => {
    // Nothing is served: a connection only shows the node is alive. The caller closes it.
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.setTimeout(1000, () => socket.destroy());
    });
    server.once("error", (error) => resolve({ error: error as NodeJS.ErrnoException }));
    server.listen(path, () => resolve({ server }));
  });
}

export type Instance = { release(): Promise<void> };

/**
 * Holds the node home for one `run`. The kernel drops the listener when the
 * process ends, however it ends, so a stale state file or a reused pid never
 * blocks the next start. "held" when a live node already listens.
 */
export async function holdInstance(home: string): Promise<Instance | "held" | "unsupported"> {
  const path = instanceSocket(home);
  if (!path) return "unsupported";
  let bound = await listen(path);
  if ("error" in bound && bound.error.code === "EADDRINUSE") {
    if (await instanceAlive(path)) return "held";
    // Left by a node that died: nobody listens on it.
    await unlink(path).catch(() => {});
    bound = await listen(path);
    if ("error" in bound && bound.error.code === "EADDRINUSE") return "held";
  }
  if ("error" in bound) throw new Error(`Cannot hold ${path}: ${bound.error.message}`);
  const { server } = bound;
  server.unref();
  return {
    release: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(path).catch(() => {});
    },
  };
}
