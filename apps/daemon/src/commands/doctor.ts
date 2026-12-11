import { AllowList, detect, loadCredentials } from "@devpit/node-core";
import type { Command } from "../context.ts";

type Check = { name: string; ok: boolean; detail: string; required: boolean };

export const doctorCommand: Command = async (_args, ctx) => {
  const found = await detect({
    env: ctx.env,
    ...(ctx.config.claude ? { claudeBin: ctx.config.claude } : {}),
  });
  const claude = found.clis.find((c) => c.name === "claude");
  const credentials = await loadCredentials(ctx.paths).catch(() => undefined);
  const list = new AllowList(ctx.paths.allowlist, ctx.paths.home);
  await list.load().catch(() => {});

  const checks: Check[] = [
    {
      name: "tmux",
      ok: found.tmux.installed,
      detail: found.tmux.installed
        ? `tmux ${found.tmux.version ?? "(unknown version)"}`
        : "not found on PATH; install tmux",
      required: true,
    },
    {
      name: "claude",
      ok: Boolean(claude?.installed),
      detail: claude?.installed
        ? `${claude.path} ${claude.version ?? ""}`.trim()
        : "not found on PATH; install Claude Code",
      required: true,
    },
    {
      name: "claude login",
      ok: claude?.loggedIn === true,
      detail:
        claude?.loggedIn === true
          ? "logged in"
          : claude?.loggedIn === false
            ? "not logged in; run `claude` and log in"
            : "unknown",
      required: true,
    },
    {
      name: "paired",
      ok: credentials !== undefined,
      detail: credentials ? `node ${credentials.nodeId}` : "run `devpit-node pair`",
      required: false,
    },
    {
      name: "folders",
      ok: list.list().length > 0,
      detail: list.list().length
        ? `${list.list().length} allowed`
        : "none yet; run `devpit-node folders add PATH`",
      required: false,
    },
  ];
  for (const c of checks)
    ctx.out(`${c.ok ? "ok  " : c.required ? "FAIL" : "warn"}  ${c.name.padEnd(13)} ${c.detail}`);
  return checks.some((c) => c.required && !c.ok) ? 1 : 0;
};
