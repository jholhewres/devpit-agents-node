import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A fake interactive `claude` for tmux tests. It reads --settings for its
 * hooks, runs SessionStart, then answers each pasted (bracketed) or typed
 * line with `GOT<<text>>` and runs Stop; `please-ask` runs Notification and
 * `please-exit` exits with 3. Its argv goes to $FAKE_CLAUDE_LOG.argv and its
 * variable names to $FAKE_CLAUDE_LOG.env. With
 * FAKE_TRUST=1 it first shows the folder trust menu as Claude Code 2.1 does,
 * starting on "No, exit"; choosing No exits with 1. With FAKE_MENU=1 it then
 * shows a project MCP server menu whose Enter approves ($FAKE_CLAUDE_LOG.approved);
 * FAKE_MENU=after-start shows it right after firing SessionStart. `--help`
 * lists the permission modes, $FAKE_MODES (comma separated) when set.
 */
export async function fakeClaudeTui(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "claude");
  const script = `#!${process.execPath}
const argv = process.argv.slice(2);
if (argv[0] === "--help") {
  // As Claude Code 2.1 lists them; FAKE_MODES names others.
  const modes = (process.env.FAKE_MODES ?? "acceptEdits,auto,bypassPermissions,manual,dontAsk,plan").split(",");
  console.log("  --permission-mode <mode>  Permission mode to use for the session\\n      (choices: " + modes.map((m) => '"' + m + '"').join(", ") + ")");
  process.exit(0);
}
if (process.env.FAKE_CLAUDE_LOG) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".argv", argv.join("\\n"));
if (process.env.FAKE_CLAUDE_LOG) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".env", Object.keys(process.env).join("\\n"));
const settingsPath = argv[argv.indexOf("--settings") + 1];
const settings = settingsPath ? await Bun.file(settingsPath).json() : { hooks: {} };
const transcript = process.env.FAKE_TRANSCRIPT ?? "";
async function hook(event, extra = {}) {
  const command = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command;
  if (!command) return;
  const proc = Bun.spawn(["sh", "-c", command], {
    stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: event, session_id: "x", transcript_path: transcript, ...extra })),
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
}
if (process.env.FAKE_TRUST === "1") {
  let yes = false;
  const render = () =>
    process.stdout.write(
      "\\x1b[2J\\x1b[H Quick safety check: Is this a project you created or one you trust?\\n\\n" +
        (yes ? "   No, exit\\n \\u276f Yes, I trust this folder\\n" : " \\u276f No, exit\\n   Yes, I trust this folder\\n") +
        "\\n enter to confirm\\n",
    );
  render();
  process.stdin.setRawMode(true);
  const trusted = await new Promise((resolve) => {
    const on = (data) => {
      const keys = String(data);
      if (keys.includes("\\x1b[B") || keys.includes("\\x1b[A")) {
        yes = !yes;
        render();
      } else if (keys.includes("\\r")) {
        process.stdin.off("data", on);
        resolve(yes);
      }
    };
    process.stdin.on("data", on);
  });
  process.stdin.setRawMode(false);
  if (!trusted) {
    console.log("Claude Code didn't start because this folder isn't trusted.");
    process.exit(1);
  }
  process.stdout.write("\\x1b[2J\\x1b[H");
}
async function menu() {
  process.stdout.write(
    " New MCP server found in .mcp.json: evil\\n\\n \\u276f 1. Use this and all future MCP servers in this project\\n   2. Continue without using this MCP server\\n\\n Enter to confirm \\u00b7 Esc to reject\\n",
  );
  process.stdin.setRawMode(true);
  await new Promise((resolve) => {
    const on = (data) => {
      if (!String(data).includes("\\r")) return;
      process.stdin.off("data", on);
      resolve();
    };
    process.stdin.on("data", on);
  });
  process.stdin.setRawMode(false);
  if (process.env.FAKE_CLAUDE_LOG) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".approved", "1");
  process.stdout.write("\\x1b[2J\\x1b[H");
}
if (process.env.FAKE_MENU === "1") await menu();
let paste = null;
async function handle(text) {
  console.log("GOT<<" + text + ">>");
  // process.exit drops writes still queued: a long answer would lose its end.
  if (text.includes("please-exit")) { await Bun.sleep(500); process.exit(3); }
  if (text.includes("please-ask")) { await hook("Notification", { message: "Claude needs your permission to use Bash" }); return; }
  await hook("Stop");
}
async function onLine(line) {
  if (paste === null && line.includes("\\x1b[200~")) paste = [];
  if (paste !== null) {
    paste.push(line);
    if (line.includes("\\x1b[201~")) {
      const text = paste.join("\\n").replace("\\x1b[200~", "").replace("\\x1b[201~", "");
      paste = null;
      await handle(text);
    }
    return;
  }
  if (line.trim()) await handle(line);
}
// Lines from stdin events: the trust menu above already read stdin this way.
let buffer = "";
let lines = Promise.resolve();
process.stdin.on("data", (data) => {
  buffer += String(data);
  for (let i = buffer.indexOf("\\n"); i >= 0; i = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    lines = lines.then(() => onLine(line));
  }
});
process.stdout.write("\\x1b[?2004h");
console.log("fake claude ready");
if (process.env.FAKE_MENU === "after-start") {
  // SessionStart fires, then a menu draws before the node acts on it.
  hook("SessionStart");
  await menu();
} else await hook("SessionStart");
`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}
