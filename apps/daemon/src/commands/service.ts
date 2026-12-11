import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "@devpit/node-core";
import type { Command, CommandContext } from "../context.ts";

const UNIT = "devpit-node.service";
const LABEL = "app.devpit.node";

/** How to start this same program with `run`: the compiled binary, or bun plus the entry file. */
export function runCommandLine(): string[] {
  const compiled = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:\\~BUN");
  return compiled ? [process.execPath, "run"] : [process.execPath, Bun.main, "run"];
}

function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

function serviceEnv(ctx: CommandContext): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "DEVPIT_NODE_HOME", "DEVPIT_NODE_CLOUD"]) {
    const value = ctx.env[key];
    if (value) env[key] = value;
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
    `ExecStart=${command.map(systemdQuote).join(" ")}`,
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

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function launchdPlist(
  command: string[],
  env: Record<string, string>,
  logPath: string,
): string {
  const args = command.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const vars = Object.entries(env)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${vars}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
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
      await mkdir(dir, { recursive: true });
      await writeFile(unitPath, systemdUnit(runCommandLine(), serviceEnv(ctx)), { mode: 0o644 });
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
  } else if (platform === "darwin") {
    const plistPath = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const uid = String(process.getuid?.() ?? "");
    if (action === "install") {
      await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
      const log = join(ctx.paths.home, "node.log");
      await writeFile(plistPath, launchdPlist(runCommandLine(), serviceEnv(ctx), log), {
        mode: 0o644,
      });
      if (!(await step(ctx, ["launchctl", "bootstrap", `gui/${uid}`, plistPath]))) return 1;
      ctx.out(`Installed and started ${plistPath}`);
      return 0;
    }
    if (action === "uninstall") {
      await step(ctx, ["launchctl", "bootout", `gui/${uid}/${LABEL}`]);
      await rm(plistPath, { force: true });
      ctx.out(`Removed ${plistPath}`);
      return 0;
    }
  } else {
    ctx.err(`Unsupported platform for a service: ${platform}`);
    return 1;
  }
  ctx.err("Usage: devpit-node service <install | uninstall>");
  return 2;
};
