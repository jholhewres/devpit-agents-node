import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "@devpit/node-core";
import type { Command, CommandContext } from "../context.ts";

const UNIT = "devpit-node.service";

/** How to start this same program with `run`: the compiled binary, or bun plus the entry file. */
/** How to run this binary with a command: the compiled binary itself, or bun with the entry file. */
export function selfCommand(command: string): string[] {
  const compiled = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:\\~BUN");
  return compiled ? [process.execPath, command] : [process.execPath, Bun.main, command];
}

export function runCommandLine(): string[] {
  return selfCommand("run");
}

/** A control character would end the line and start a directive of its own. */
function hasControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** A quoted unit value; `$` is expanded only in ExecStart=, so only there is it doubled. */
function systemdQuote(value: string, exec = false): string {
  if (hasControl(value)) throw new Error("A service value cannot hold control characters.");
  const quoted = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${exec ? quoted.replace(/\$/g, "$$$$") : quoted}"`;
}

function serviceEnv(ctx: CommandContext): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "DEVPIT_NODE_CLOUD"]) {
    const value = ctx.env[key];
    if (value) env[key] = value;
  }
  // The home this command used, resolved: the service runs from another folder.
  if (ctx.env.DEVPIT_NODE_HOME) env.DEVPIT_NODE_HOME = ctx.paths.home;
  // The service runs from another folder: only absolute, plain PATH entries keep their meaning.
  if (env.PATH) {
    const path = env.PATH.split(":").filter((e) => e.startsWith("/") && !hasControl(e));
    if (path.length) env.PATH = [...new Set(path)].join(":");
    else delete env.PATH;
  }
  return env;
}

export function systemdUnit(command: string[], env: Record<string, string>): string {
  const lines = [
    "[Unit]",
    "Description=devpit Agents node",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${command.map((part) => systemdQuote(part, true)).join(" ")}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`),
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

async function step(ctx: CommandContext, cmd: string[]): Promise<boolean> {
  const result = await exec(cmd, { env: ctx.env, timeoutMs: 30_000 });
  if (result.code !== 0) {
    ctx.err(`\`${cmd.join(" ")}\` failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return false;
  }
  return true;
}

export const serviceCommand: Command = async (args, ctx) => {
  const [action] = args;
  const home = ctx.env.HOME || homedir();
  const platform = ctx.env.DEVPIT_NODE_PLATFORM || process.platform;
  if (platform === "linux") {
    const dir = join(ctx.env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
    const unitPath = join(dir, UNIT);
    if (action === "install") {
      let unit: string;
      try {
        unit = systemdUnit(runCommandLine(), serviceEnv(ctx));
      } catch (error) {
        ctx.err(`Cannot write the service: ${(error as Error).message}`);
        return 1;
      }
      await mkdir(dir, { recursive: true });
      await writeFile(unitPath, unit, { mode: 0o644 });
      if (!(await step(ctx, ["systemctl", "--user", "daemon-reload"]))) return 1;
      if (!(await step(ctx, ["systemctl", "--user", "enable", "--now", UNIT]))) return 1;
      ctx.out(`Installed and started ${unitPath}`);
      ctx.out("Logs: journalctl --user -u devpit-node -f");
      ctx.out("To keep it running after logout: sudo loginctl enable-linger $USER");
      return 0;
    }
    if (action === "uninstall") {
      await step(ctx, ["systemctl", "--user", "disable", "--now", UNIT]);
      await rm(unitPath, { force: true });
      await step(ctx, ["systemctl", "--user", "daemon-reload"]);
      ctx.out(`Removed ${unitPath}`);
      return 0;
    }
  } else {
    // macOS packaging is outside the MVP: there, `devpit-node run` runs the node.
    ctx.err(
      `A service is installed on Linux only for now (not ${platform}); use \`devpit-node run\`.`,
    );
    return 1;
  }
  ctx.err("Usage: devpit-node service <install | uninstall>");
  return 2;
};
