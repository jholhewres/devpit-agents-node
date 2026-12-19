import { endTree } from "./windows/kernel.ts";
import { windows } from "./windows/path.ts";
import { programPath } from "./windows/programs.ts";

export type ExecResult = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Output went past the cap: it was cut and the process killed. */
  truncated?: boolean;
};
export type Exec = (
  cmd: string[],
  options?: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    cwd?: string;
    /** Bytes kept from each stream; past it the process is killed (default 1 MiB). */
    maxBytes?: number;
    /** Written to the process's stdin, which is then closed. */
    input?: string;
  },
) => Promise<ExecResult>;

/** Grace after the kill for the pipes to close; a child that keeps them open is left behind. */
const DRAIN_MS = 1000;

/** Reads a stream up to `max` bytes; calls `over` once past it, stops at `deadline`. */
async function readCapped(
  stream: ReadableStream<Uint8Array>,
  max: number,
  over: () => void,
  deadline: Promise<void>,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stop = deadline.then(() => undefined);
  try {
    while (true) {
      const next = await Promise.race([reader.read(), stop]);
      if (!next || next.done) break;
      const room = max - size;
      if (next.value.byteLength > room) {
        chunks.push(next.value.subarray(0, room));
        size = max;
        over();
        break;
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** `run`, with at most `most` commands at once; the rest wait their turn. */
export function limited(run: Exec, most: number): Exec {
  const waiting: (() => void)[] = [];
  let running = 0;
  return async (cmd, options) => {
    if (running >= most) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await run(cmd, options);
    } finally {
      // Its place goes straight to the next one.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** Runs a command without a shell; each output stream is bounded and the process killed on timeout. */
export const exec: Exec = async (cmd, options = {}) => {
  const [name = "", ...args] = cmd;
  const program = programPath(name, options.env);
  if (!program) throw new Error(`${name} was not found on this computer.`);
  const proc = Bun.spawn([program, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: options.input !== undefined ? new TextEncoder().encode(options.input) : "ignore",
    // Its own process group, so a kill reaches whatever it started too.
    // On Windows that would open a console window for each program it starts.
    ...(windows ? { windowsHide: true } : { detached: true }),
    ...(options.env ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  const max = options.maxBytes ?? 1024 * 1024;
  let timedOut = false;
  let truncated = false;
  let release: () => void = () => {};
  const deadline = new Promise<void>((resolve) => {
    release = resolve;
  });
  const kill = () => {
    if (windows) return endTree(proc.pid);
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
  };
  const cut = () => {
    truncated = true;
    kill();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
    setTimeout(release, DRAIN_MS);
  }, options.timeoutMs ?? 10_000);
  // Once the process ends, a child still holding its pipes gets only the drain time.
  let drain: ReturnType<typeof setTimeout> | undefined;
  proc.exited.then(() => {
    clearTimeout(timer);
    drain = setTimeout(release, DRAIN_MS);
  });
  const [stdout, stderr] = await Promise.all([
    readCapped(proc.stdout, max, cut, deadline),
    readCapped(proc.stderr, max, cut, deadline),
  ]);
  const code = await Promise.race([proc.exited, deadline.then(() => -1)]);
  clearTimeout(timer);
  clearTimeout(drain);
  release();
  return { code, stdout, stderr, timedOut, ...(truncated ? { truncated } : {}) };
};

/** One argument as a shell reads it back, whatever is in it. */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}
