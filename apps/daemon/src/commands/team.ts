import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { detect, exec, type NotApart } from "@devpit/node-core";
import type { Command, CommandContext } from "../context.ts";
import { peopleOf } from "../people.ts";
import { installCommand } from "./doctor.ts";
import { commandFor } from "./service.ts";

const USAGE = "Usage: devpit-node team [status|enable [--yes]|disable]";

/** What whoever owns the computer has to know before a team uses it (ADR-0015). */
const LIMITS = [
  "Anyone who uses this computer through the team can copy the team's Claude Code login, or put another in its place.",
  "The project's folder is shared: code one person leaves there, if another's agent runs it, can read that other person's conversations.",
  "Docker and your SSH key are off in the team's sessions.",
];

const PROFILE = "/etc/apparmor.d/devpit-bwrap";
const PROFILE_TEXT = `abi <abi/4.0>,
include <tunables/global>

profile devpit-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
`;

/** Runs a command the person sees and answers, as the password of sudo. */
async function shown(
  cmd: string[],
  env: Record<string, string | undefined>,
  input?: string,
): Promise<boolean> {
  const proc = Bun.spawn(cmd, {
    env,
    stdin: input === undefined ? "inherit" : new TextEncoder().encode(input),
    stdout: "inherit",
    stderr: "inherit",
  });
  return (await proc.exited) === 0;
}

async function agrees(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await ask.question(`${question} [y/N] `)).trim());
  } finally {
    ask.close();
  }
}

/** Whether this system lets only programs with a profile make a view of their own. */
const restricted = () =>
  Bun.file("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
    .text()
    .then(
      (text) => text.trim() === "1",
      () => false,
    );

/** Whether the proxy's address carries a password, which every person's process is given. */
const proxyTells = (env: Record<string, string | undefined>) =>
  Object.entries(env).some(
    ([name, value]) => /^(https?|all)_proxy$/i.test(name) && value?.includes("@"),
  );

/** The one step that needs the administrator, and only where something is missing. */
async function letIn(ctx: CommandContext, problem: NotApart): Promise<boolean> {
  if (problem.code === "barrier_missing") {
    const line = installCommand(ctx, "bubblewrap");
    ctx.out(`${problem.message} This installs it, with the administrator's password:\n  ${line}`);
    if (!line.startsWith("sudo ")) return false;
    return (await agrees("Run it?")) && shown(line.split(" "), ctx.env);
  }
  // Ubuntu lets only programs with a profile make a view of their own.
  if (
    problem.code !== "barrier_blocked" ||
    !(await restricted()) ||
    !existsSync("/etc/apparmor.d/abi/4.0") ||
    existsSync(PROFILE)
  )
    return false;
  ctx.out(
    `This system stops bubblewrap from keeping people apart. This allows it, with the administrator's password, in ${PROFILE}:\n\n${PROFILE_TEXT}`,
  );
  if (!(await agrees("Write it?"))) return false;
  const load = `cat > ${PROFILE} && chmod 644 ${PROFILE} && apparmor_parser -r ${PROFILE}`;
  // One the system does not take is not left for its next start.
  const line = `{ ${load}; } || { rm -f ${PROFILE}; exit 1; }`;
  return shown(["sudo", "/bin/sh", "-c", line], ctx.env, PROFILE_TEXT);
}

export const teamCommand: Command = async (args, ctx) => {
  const [what = "status", flag, ...rest] = args;
  const yes = flag === "--yes" && what === "enable";
  if (!["status", "enable", "disable"].includes(what) || rest.length || (flag && !yes)) {
    ctx.err(USAGE);
    return 2;
  }
  const { clis } = await detect({
    env: ctx.env,
    ...(ctx.config.claude ? { claudeBin: ctx.config.claude } : {}),
  });
  const claude = clis.find((cli) => cli.name === "claude")?.path;
  const people = peopleOf(ctx, { claudeBin: () => claude });
  const again = `Restart the node for devpit Agents to know: ${commandFor(ctx.nodeEnv)} service install. Open sessions go on.`;
  if (what === "disable") {
    await people.give(false);
    ctx.out(
      `This computer takes no new work for a team. What it keeps of its people stays. ${again}`,
    );
    return 0;
  }
  if (what === "status") {
    const problem = await people.look();
    if (!problem) ctx.out("A team may use this computer: each person is kept apart.");
    else ctx.out(`${problem.message}${problem.fix ? `\nfix: ${problem.fix}` : ""}`);
    return problem ? 1 : 0;
  }

  ctx.out("Before a team uses this computer:");
  for (const limit of LIMITS) ctx.out(`  - ${limit}`);
  if (proxyTells(ctx.env))
    ctx.out("  - The password in your proxy's address can be read by the team.");
  if (!yes && !(await agrees("Go on?"))) {
    ctx.err("Nothing was changed.");
    return 1;
  }
  let problem = await people.barrier();
  // Installed first, and then perhaps blocked: at most one step of each.
  for (let step = 0; problem && step < 2; step++) {
    if (!(await letIn(ctx, problem))) break;
    problem = await people.barrier();
  }
  if (problem) {
    ctx.err(`A team cannot use this computer yet. ${problem.message}`);
    return 1;
  }
  if (!claude) {
    ctx.err("Claude Code is not installed: curl -fsSL https://claude.ai/install.sh | bash");
    return 1;
  }
  if (!(await people.loggedIn())) {
    const own = await exec([claude, "auth", "status", "--json"], {
      env: ctx.env,
      timeoutMs: 15_000,
    })
      .then(({ stdout }) => Object(JSON.parse(stdout)).email as unknown)
      .catch(() => undefined);
    ctx.out(
      "The team needs a Claude Code login of its own, once: a separate one keeps your conversations out of the team's sight.",
    );
    ctx.out(
      `Use the account this computer already has${typeof own === "string" ? ` (${own})` : ""}. No API key is needed.`,
    );
    await shown([claude, "auth", "login"], await people.loginEnv());
  }
  await people.give(true);
  const left = await people.look();
  if (left) {
    await people.give(false);
    ctx.err(`A team cannot use this computer yet. ${left.message}`);
    return 1;
  }
  ctx.out(`A team may use this computer: each person is kept apart. ${again}`);
  return 0;
};
