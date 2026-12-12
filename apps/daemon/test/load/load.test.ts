import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import type { Measured } from "./rig.ts";
import { SCENARIOS } from "./scenarios.ts";

/**
 * The node under load (docs/runtime.md), in a container with at most 4 CPUs and
 * 8 GB: the compiled node, a cloud and a Claude Code made up for it. Opt-in:
 * `DEVPIT_TEST_LOAD=ci` runs the short one, `all` every other one, and names
 * separated by commas those. With `DEVPIT_LOAD_REPORT=path` it writes what it
 * measured there.
 */
const asked = process.env.DEVPIT_TEST_LOAD ?? "";
const all = Object.keys(SCENARIOS).filter((name) => name !== "ci");
const names = asked === "all" ? all : asked.split(",").filter(Boolean);
const root = new URL("../../../../", import.meta.url).pathname;
const IMAGE = "devpit-node-load";

type Report = {
  name: string;
  about: string;
  measures: Record<string, Measured | number | string>;
  checks: { what: string; ok: boolean; got: string }[];
};

let dir: string;
const reports: Report[] = [];

function local(cmd: string[]): void {
  const proc = Bun.spawnSync(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0)
    throw new Error(`${cmd.slice(0, 4).join(" ")}: ${proc.stdout}${proc.stderr}`);
}

beforeAll(async () => {
  if (!names.length) return;
  dir = await mkdtemp(join(tmpdir(), "devpit-node-load-"));
  local([process.execPath, "apps/daemon/scripts/build.ts", "--outfile", join(dir, "devpit-node")]);
  for (const [from, to] of [
    ["driver", "driver"],
    ["fake-claude", "claude"],
  ] as const)
    local([
      ...[process.execPath, "build", "--compile", "--minify"],
      ...[`apps/daemon/test/load/${from}.ts`, "--outfile", join(dir, to)],
    ]);
  await chmod(dir, 0o755);
  local(["docker", "build", "-q", "-t", IMAGE, "apps/daemon/test/load"]);
}, 600_000);

afterAll(async () => {
  if (!names.length) return;
  await rm(dir, { recursive: true, force: true });
  const path = process.env.DEVPIT_LOAD_REPORT;
  if (!path || !reports.length) return;
  await mkdir(join(path, ".."), { recursive: true });
  await Bun.write(path, `${markdown(reports)}\n`);
});

const COLUMNS: [string, (m: Measured) => string | number][] = [
  ["Memory (MB)", (m) => m.memoryMb],
  ["At most", (m) => m.memoryMaxMb],
  ["CPU (% of a core)", (m) => m.cpuPercent],
  ["Loop p99 (ms)", (m) => m.loopP99Ms],
  ["Loop max (ms)", (m) => m.loopMaxMs],
  ["Threads", (m) => m.threads],
  ["Open files", (m) => m.openFiles],
  ["tmux server CPU (%)", (m) => m.tmuxCpuPercent],
  ["Proxy (MB each)", (m) => m.proxyMb || "-"],
  [
    "Commands a second",
    (m) => Math.round(Object.values(m.commands).reduce((a, b) => a + b, 0) * 100) / 100,
  ],
  ["Messages a second", (m) => m.messagesPerSecond],
];
const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;

function markdown(reports: Report[]): string {
  const measured = reports.flatMap((r) =>
    Object.entries(r.measures).flatMap(([what, m]) =>
      typeof m === "object" ? [row([what, ...COLUMNS.map(([, of]) => of(m))])] : [],
    ),
  );
  const said = reports.map((r) =>
    [
      `### ${r.about} (\`${r.name}\`)`,
      "",
      ...Object.entries(r.measures).flatMap(([what, m]) =>
        typeof m === "object" ? [] : [`- ${what}: ${m}`],
      ),
      ...r.checks.map((c) => `- ${c.ok ? "ok" : "**FAILED**"}: ${c.what} (${c.got.slice(0, 300)})`),
    ].join("\n"),
  );
  return [
    "## The node's own process",
    "",
    row(["", ...COLUMNS.map(([name]) => name)]),
    row(["---", ...COLUMNS.map(() => "---")]),
    ...measured,
    "",
    "## Scenarios",
    "",
    said.join("\n\n"),
  ].join("\n");
}

describe.if(names.length > 0)("the node under load", () => {
  for (const name of names) {
    const scenario = SCENARIOS[name];
    if (!scenario) throw new Error(`no scenario ${name}`);
    test(
      `${name}: ${scenario.about}`,
      async () => {
        const container = `${IMAGE}-${process.pid}-${name}`;
        const proc = Bun.spawn(
          [
            ...["docker", "run", "--rm", "--init", "--name", container],
            ...[
              "--cpus",
              String(Math.min(4, availableParallelism())),
              "--memory",
              "8g",
              "--network",
              "none",
              "--cap-drop",
              "ALL",
            ],
            ...["--security-opt", "no-new-privileges", "--pids-limit", "2000"],
            // A disk of its own, small enough to fill.
            ...["--tmpfs", "/data:exec,size=500m,uid=1000,mode=700", "-v", `${dir}:/load:ro`],
            ...["-e", "SHOW_LOG", IMAGE, "/load/driver", name],
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const late = setTimeout(
          () => Bun.spawnSync(["docker", "rm", "-f", container]),
          scenario.minutes * 60_000,
        );
        const [out, err] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        clearTimeout(late);
        const last = out.trim().split("\n").at(-1) ?? "";
        if (!last.startsWith("{")) throw new Error(`${name} said nothing:\n${out}\n${err}`);
        const report: Report = JSON.parse(last);
        reports.push(report);
        console.log(`${name}: ${JSON.stringify(report.measures)}`);
        const failed = report.checks.filter((c) => !c.ok);
        if (failed.length || process.env.SHOW_LOG) console.error(err);
        expect(failed).toEqual([]);
      },
      (scenario.minutes + 1) * 60_000,
    );
  }
});
