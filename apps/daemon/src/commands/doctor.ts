import { detect } from "@devpit/node-core";
import type { Command } from "../context.ts";
import { readLocalState } from "../local.ts";

type Check = { name: string; ok: boolean; detail: string; required: boolean };

export const doctorCommand: Command = async (_args, ctx) => {
  const found = await detect({
    env: ctx.env,
    ...(ctx.config.claude ? { claudeBin: ctx.config.claude } : {}),
  });
  const claude = found.clis.find((c) => c.name === "claude");
  const local = await readLocalState(ctx);
  const { credentials, folders } = local;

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
      detail: credentials
        ? `node ${credentials.nodeId}`
        : (local.credentialsError ?? "run `devpit-node pair`"),
      // A refused file is a fault to fix, not a step still to take.
      required: local.credentialsError !== undefined,
    },
    {
      name: "folders",
      ok: folders > 0,
      detail: local.foldersError
        ? local.foldersError
        : folders
          ? `${folders} allowed`
          : "none yet; run `devpit-node folders add PATH`",
      required: local.foldersError !== undefined,
    },
  ];
  for (const c of checks)
    ctx.out(`${c.ok ? "ok  " : c.required ? "FAIL" : "warn"}  ${c.name.padEnd(13)} ${c.detail}`);
  return checks.some((c) => c.required && !c.ok) ? 1 : 0;
};
