export type ExecResult = { code: number; stdout: string; stderr: string; timedOut: boolean };
export type Exec = (
  cmd: string[],
  options?: { timeoutMs?: number; env?: Record<string, string | undefined>; cwd?: string },
) => Promise<ExecResult>;

/** Runs a command without a shell; output is capped and the process killed on timeout. */
export const exec: Exec = async (cmd, options = {}) => {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    ...(options.env ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, options.timeoutMs ?? 10_000);
  const cap = (s: string) => (s.length > 1_000_000 ? s.slice(0, 1_000_000) : s);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, stdout: cap(stdout), stderr: cap(stderr), timedOut };
};
