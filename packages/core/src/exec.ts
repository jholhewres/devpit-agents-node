export type ExecResult = { code: number; stdout: string; stderr: string; timedOut: boolean };
export type Exec = (
  cmd: string[],
  options?: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    cwd?: string;
    /** Bytes kept from each stream; past it the process is killed (default 1 MiB). */
    maxBytes?: number;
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

/** Runs a command without a shell; each output stream is bounded and the process killed on timeout. */
export const exec: Exec = async (cmd, options = {}) => {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    ...(options.env ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  const max = options.maxBytes ?? 1024 * 1024;
  let timedOut = false;
  let release: () => void = () => {};
  const deadline = new Promise<void>((resolve) => {
    release = resolve;
  });
  const kill = () => proc.kill("SIGKILL");
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
    setTimeout(release, DRAIN_MS);
  }, options.timeoutMs ?? 10_000);
  const [stdout, stderr] = await Promise.all([
    readCapped(proc.stdout, max, kill, deadline),
    readCapped(proc.stderr, max, kill, deadline),
  ]);
  const code = await Promise.race([proc.exited, deadline.then(() => -1)]);
  clearTimeout(timer);
  release();
  return { code, stdout, stderr, timedOut };
};
