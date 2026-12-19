import { chmod, cp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SpecialistFinding, SpecialistPackage } from "@devpit/protocol";
import { label, specialistRef } from "@devpit/protocol";
import { within } from "../canonical.ts";
import { maskTold } from "../mask.ts";
import type { Work } from "../supervisor.ts";
import { SpecialistRefused } from "./signed.ts";

/** Attackers read the code and nothing else; devflow's own tools for them. */
const READ_ONLY = [
  "--setting-sources",
  "",
  "--permission-mode",
  "dontAsk",
  "--no-session-persistence",
  "--disable-slash-commands",
];
const MAX_REPORT = 8 * 1024 * 1024;
const FINDINGS = 100;

export type Report = {
  counts: { confirmed: number; refuted: number; notTested: number };
  findings: SpecialistFinding[];
};

/** devflow's settings for one attack: only its attack, only in Docker, only this image. */
export function attackSettings(
  pkg: SpecialistPackage,
  { image, test, model }: { image: string; test: string; model?: string | undefined },
): Record<string, string> {
  const config = {
    version: 2,
    enabled: true,
    stages: [
      { uses: "builtin/review", enabled: false },
      {
        uses: "builtin/attack",
        run: "release",
        sandbox: "docker",
        image,
        test,
        ...(model ? { model } : {}),
      },
    ],
  };
  return {
    // JSON is YAML too, and has no way to be read otherwise.
    ".devflow/devflow.yaml": `${JSON.stringify(config, null, 2)}\n`,
    ".devflow/reviewers/devflow-security.overlay.md": `${pkg.instructions}\n`,
  };
}

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** The programs devflow finds: only these, by their own paths, and the system's. */
export type Programs = {
  claude: string;
  docker: string;
  /** The Docker that was looked at, which is the one every test goes to. */
  dockerAt: string;
  git: string;
};

/** What devflow itself starts besides them; the rest it may look for, it does not find. */
const SYSTEM = ["sh", "env", "nice"];
/** The most one file of a test's may weigh, in bytes. */
const MOST_FILE = 512 * 1024 * 1024;

/**
 * devflow's whole PATH: a folder with the few programs it needs. Nothing else is
 * found, as some tools (Poetry) run code a repository brings when only asked
 * where they are. Claude Code starts with none of the operator's settings, hooks
 * or plugins, and its reads stay in the copy.
 */
export async function programs(dir: string, at: Programs, path = ""): Promise<string> {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const put = async (name: string, script: string) => {
    await writeFile(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    await chmod(join(bin, name), 0o700);
  };
  // `--allowedTools` would let it read anywhere; without it, only in its folder.
  await put(
    "claude",
    `drop=
for arg do
  shift
  [ "$arg" = --allowedTools ] && { drop=1; continue; }
  case "$arg" in --*) drop= ;; esac
  [ -n "$drop" ] || set -- "$@" "$arg"
done
PATH=${quoted(path)}; export PATH
exec ${quoted(at.claude)} "$@" ${READ_ONLY.map(quoted).join(" ")}`,
  );
  // Never downloads, keeps no log on the disk, and leaves no container behind
  // when devflow stopped listening to a test that prints too much.
  await put(
    "docker",
    `DOCKER_HOST=${quoted(at.dockerAt)}; export DOCKER_HOST; unset DOCKER_CONTEXT
[ "$1" = run ] || exec ${quoted(at.docker)} "$@"
shift
name= last=
for arg do
  [ "$last" = --name ] && { name=$arg; break; }
  last=$arg
done
${quoted(at.docker)} run --pull=never --log-driver=none --ulimit fsize=${MOST_FILE} "$@"
code=$?
[ -n "$name" ] && ${quoted(at.docker)} rm --force "$name" >/dev/null 2>&1
exit $code`,
  );
  await put("git", `exec ${quoted(at.git)} "$@"`);
  for (const name of SYSTEM) {
    const real = Bun.which(name, { PATH: "/usr/bin:/bin" });
    if (real) await put(name, `exec ${quoted(real)} "$@"`);
  }
  return bin;
}

const text = (value: unknown, max: number) => {
  const read = label(max).safeParse(
    maskTold(String(value ?? ""))
      .replace(/\p{C}+/gu, " ")
      .slice(0, max),
  );
  return read.success ? read.data : "";
};
const STATUS: Record<string, SpecialistFinding["status"]> = {
  confirmed: "confirmed",
  refuted: "refuted",
};
const SEVERITY: Record<string, SpecialistFinding["severity"]> = {
  critical: "critical",
  high: "high",
  medium: "medium",
};

/** What devflow's report says, as data. Only a test that ran confirms or refutes. */
export function readReport(data: unknown): Report | undefined {
  const hypotheses = Object(data).hypotheses;
  if (!Array.isArray(hypotheses)) return undefined;
  const counts = { confirmed: 0, refuted: 0, notTested: 0 };
  const findings: SpecialistFinding[] = [];
  for (const raw of hypotheses) {
    const one = Object(raw);
    const status = STATUS[String(one.status)] ?? "not_tested";
    counts[status === "not_tested" ? "notTested" : status]++;
    const line = Number.isSafeInteger(one.line) && one.line >= 0 ? one.line : undefined;
    const ref = specialistRef.safeParse(one.id);
    findings.push({
      // The model names it: one that reads as a secret is not told.
      ...(ref.success && maskTold(ref.data) === ref.data ? { ref: ref.data } : {}),
      title: text(one.title, 300) || "Untitled",
      severity: SEVERITY[String(one.severity)] ?? "low",
      status,
      ...(one.class ? { class: text(one.class, 64) } : {}),
      ...(one.file ? { file: text(one.file, 1024) } : {}),
      ...(line === undefined ? {} : { line }),
    });
  }
  const order = ["confirmed", "not_tested", "refuted"];
  findings.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  return { counts, findings: findings.slice(0, FINDINGS) };
}

/** Reads up to `max` of a stream and lets the rest go, so nothing waits on it. */
async function drain(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const kept: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size < max) kept.push(chunk.subarray(0, max - size));
    size += chunk.byteLength;
  }
  return new TextDecoder().decode(Buffer.concat(kept));
}

export type AttackRun = {
  work: Work;
  devflow: string;
  programs: Programs;
  /** The run's own folder, with the copy of the project in `project`. */
  dir: string;
  project: string;
  paths: string[];
  /** Where the report is kept, with the exploits. */
  reportDir: string;
  env: Record<string, string>;
  onPid: (pid: number) => Promise<void>;
};

/** devflow over the copy. Nothing it keeps is outside the run's folder. */
async function devflow(run: AttackRun, args: string[]) {
  const { work, dir, project, env } = run;
  const path = await programs(dir, run.programs, env.PATH);
  const config = join(dir, "config");
  await mkdir(join(config, "devflow"), { recursive: true, mode: 0o700 });
  await writeFile(join(config, "devflow", "consent.json"), JSON.stringify({ enabled: [project] }), {
    mode: 0o600,
  });
  const proc = await work.spawn([run.devflow, "--root", project, ...args], {
    cwd: project,
    env: {
      ...env,
      PATH: path,
      XDG_CONFIG_HOME: config,
      XDG_CACHE_HOME: join(dir, "cache"),
      XDG_STATE_HOME: join(dir, "state"),
      XDG_DATA_HOME: join(dir, "data"),
      // devflow shows a project with a Cargo.toml the operator's own otherwise.
      CARGO_HOME: join(dir, "cargo"),
      DEVFLOW_NO_UPDATE: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  await run.onPid(proc.pid);
  await Promise.resolve(proc.stdin.end()).catch(() => {});
  const [stdout] = await Promise.all([
    drain(proc.stdout, 64 * 1024),
    // It may quote the code, so it is not kept.
    drain(proc.stderr, 0),
  ]);
  return { code: await proc.exited, stdout };
}

/**
 * Whether the sandbox runs a test of this project and tells a failing one from
 * a passing one, with no model called.
 */
export async function proveSandbox(run: AttackRun): Promise<void> {
  const { code, stdout } = await devflow(run, ["doctor", "--attack"]);
  // It also ends well when it had nothing to try: only its own last word counts.
  if (code !== 0 || !stdout.includes("ok  the attack is ready here"))
    throw new SpecialistRefused(
      "sandbox_unproven",
      "The project's tests do not run in the isolated environment, so nothing was attacked.",
    );
}

export async function attack(run: AttackRun): Promise<Report> {
  const out = ["--sarif", join(run.dir, "report.sarif"), "--junit", join(run.dir, "report.xml")];
  const { code, stdout } = await devflow(run, ["attack", "--surface", ...run.paths, ...out]);
  const failed = () =>
    new SpecialistRefused("attack_failed", "The attack could not run; nothing was shown.");
  // 1 is an attack that confirmed a hole.
  if (code !== 0 && code !== 1) throw failed();
  let vault: string;
  let path: string;
  try {
    // Where they really are: what is named may lead out by a link or by `..`.
    vault = await realpath(String(JSON.parse(stdout).vault));
    path = await realpath(join(vault, "attack.json"));
    if (!within(vault, await realpath(join(run.dir, "cache"))) || !within(path, vault))
      throw failed();
  } catch {
    throw failed();
  }
  const raw = await readFile(path, "utf8").catch(() => "");
  if (!raw || raw.length > MAX_REPORT) throw failed();
  const report = readReport(JSON.parse(raw));
  if (!report) throw failed();
  await rm(run.reportDir, { recursive: true, force: true });
  await mkdir(run.reportDir, { recursive: true, mode: 0o700 });
  await cp(vault, run.reportDir, { recursive: true, verbatimSymlinks: true });
  return report;
}
