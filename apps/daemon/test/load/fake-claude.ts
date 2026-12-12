/**
 * The load tests' Claude Code: it draws a prompt, streams, calls tools, fires
 * the node's hooks, asks for permission, keeps the devpit MCP's proxy open and
 * writes a transcript, at the pace its message sets (`planIn`). Compiled, since
 * the container has no bun.
 */
import { appendFileSync, mkdirSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { planIn, streamed } from "./plan.ts";

const argv = process.argv.slice(2);
const after = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
/** Written before it goes on: what `process.exit` finds still queued is lost. */
function out(value: unknown): void {
  const bytes = new TextEncoder().encode(`${JSON.stringify(value)}\n`);
  for (let at = 0; at < bytes.length; ) at += writeSync(1, bytes, at);
}

if (argv[0] === "--version") {
  console.log("2.1.346 (Claude Code)");
  process.exit(0);
}
if (argv[0] === "--help") {
  const modes = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"];
  console.log(
    `  --permission-mode <mode>  Mode (choices: ${modes.map((m) => `"${m}"`).join(", ")})`,
  );
  process.exit(0);
}
if (argv[0] === "auth") {
  out({ loggedIn: true, authMethod: "x" });
  process.exit(0);
}
if (argv.includes("mcp")) {
  console.log("No MCP servers configured.");
  process.exit(0);
}

async function headless(): Promise<void> {
  const nanobot = argv.includes("--no-session-persistence");
  const text = (await new Response(Bun.stdin.stream()).text()).split("\n")[0] ?? "";
  const said = JSON.stringify(JSON.parse(text).message.content);
  const session_id = `cli-${process.pid}`;
  out({
    type: "system",
    subtype: "init",
    session_id,
    model: "fake",
    permissionMode: "dontAsk",
    tools: [],
    mcp_servers: nanobot ? [] : [{ name: "devpit", status: "connected" }],
  });
  let result = '{"kind":"result","summary":"Two things.","items":[]}';
  if (!nanobot) {
    const plan = planIn(said);
    const pieces = streamed(plan);
    for (const [i, piece] of pieces.entries()) {
      const delta = { type: "text_delta", text: piece };
      out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta } });
      if (plan.tool && i % plan.tool === plan.tool - 1) {
        const id = `tu${i}`;
        const call = { type: "tool_use", id, name: "mcp__x__y", input: { i } };
        out({ type: "assistant", message: { content: [call] } });
        const back = { type: "tool_result", tool_use_id: id, content: "z".repeat(20_000) };
        out({ type: "user", message: { content: [back] } });
      }
      await Bun.sleep(plan.every);
    }
    result = pieces.join("");
    out({ type: "assistant", message: { content: [{ type: "text", text: result }] } });
  } else await Bun.sleep(1000);
  const usage = { input_tokens: 3, output_tokens: 5 };
  out({ type: "result", subtype: "success", is_error: false, result, session_id, usage });
}

type Hooks = Record<string, { hooks: { command: string }[] }[]>;

async function interactive(): Promise<void> {
  const settings = after("--settings");
  const { hooks = {} }: { hooks?: Hooks } = settings ? await Bun.file(settings).json() : {};
  const id = after("--resume") ?? crypto.randomUUID();
  const transcript = join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    "projects",
    process.cwd().replaceAll(/[^A-Za-z0-9]/g, "-"),
    `${id}.jsonl`,
  );
  mkdirSync(dirname(transcript), { recursive: true });
  const write = (entry: unknown) => appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
  write({ type: "summary" });

  async function hook(hook_event_name: string, extra: object = {}): Promise<void> {
    const command = hooks[hook_event_name]?.[0]?.hooks[0]?.command;
    if (!command) return;
    const body = { hook_event_name, session_id: id, transcript_path: transcript, ...extra };
    await Bun.spawn(["sh", "-c", command], {
      stdin: new TextEncoder().encode(JSON.stringify(body)),
      stdout: "ignore",
      stderr: "ignore",
    }).exited;
  }

  // As Claude Code does, the devpit MCP stays connected while the session lives.
  const config = after("--mcp-config");
  const devpit = config ? (await Bun.file(config).json()).mcpServers?.devpit : undefined;
  if (devpit?.command) {
    const proxy = Bun.spawn([devpit.command, ...devpit.args], {
      env: { ...process.env, ...devpit.env },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    proxy.stdin.flush();
  }

  let keys: ((data: string) => void) | undefined;
  const prompt = () => process.stdout.write("\r\x1b[K❯ ");

  /** A permission dialog as Claude Code 2.1 draws it, until an answer. */
  async function permission(step: number): Promise<void> {
    const command = `echo step-${step}`;
    const options = ["Yes", "Yes, and always allow access to this folder", "No"];
    let at = 0;
    const line = (c: string) => c.repeat(40);
    const draw = () =>
      process.stdout.write(
        `\x1b[2J\x1b[H${line("─")}\r\n Bash command\r\n Run step ${step}\r\n${line("╌")}\r\n ${command}\r\n${line("╌")}\r\n Do you want to proceed?\r\n${options
          .map((o, i) => `${i === at ? " ❯ " : "   "}${i + 1}. ${o}`)
          .join("\r\n")}\r\n\r\n tab to amend · esc to cancel\r\n`,
      );
    const cwd = process.cwd();
    await hook("PermissionRequest", {
      tool_name: "Bash",
      tool_input: { command, description: `Run step ${step}` },
      cwd,
    });
    draw();
    void hook("Notification", { message: "Claude needs your permission to use Bash" });
    await new Promise<void>((resolve) => {
      keys = (data) => {
        if (data.endsWith("B")) at = Math.min(at + 1, options.length - 1);
        else if (data.endsWith("A")) at = Math.max(at - 1, 0);
        else if (data.includes("\r")) return resolve();
        draw();
      };
    });
    keys = undefined;
    process.stdout.write("\x1b[2J\x1b[H");
  }

  async function work(text: string): Promise<void> {
    process.stdout.write(`\r\n> ${text.slice(-60)}\r\n`);
    await hook("UserPromptSubmit", { prompt: text });
    const plan = planIn(text);
    for (const [i, piece] of streamed(plan).entries()) {
      if (plan.ask && i === plan.ask) await permission(i);
      const tool_input = { command: `echo ${i}` };
      await hook("PreToolUse", { tool_name: "Bash", tool_input, cwd: process.cwd() });
      const call = { type: "tool_use", id: `t${i}`, name: "Bash", input: tool_input };
      write({ type: "assistant", message: { content: [call] } });
      write({ type: "user", message: { content: [{ type: "tool_result", content: piece }] } });
      for (let at = 0; at < piece.length; at += 80)
        process.stdout.write(`${piece.slice(at, at + 80)}\r\n`);
      await Bun.sleep(plan.every);
    }
    write({ type: "assistant", message: { content: [{ type: "text", text: "All done." }] } });
    process.stdout.write("All done.\r\n");
    await hook("Stop");
    prompt();
  }

  let typed = "";
  let turns = Promise.resolve();
  process.stdin.setRawMode?.(true);
  process.stdin.on("data", (data) => {
    const said = String(data);
    if (keys) return keys(said);
    typed += said;
    // An Enter outside a paste sends what is at the prompt.
    const pasting = typed.lastIndexOf("\x1b[200~") > typed.lastIndexOf("\x1b[201~");
    if (pasting || !typed.endsWith("\r")) return;
    const text = typed.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "").trim();
    typed = "";
    if (text === "/exit") process.exit(0);
    if (text) turns = turns.then(() => work(text));
  });
  process.stdout.write("\x1b[?2004h");
  await hook("SessionStart");
  prompt();
}

if (argv.includes("-p")) {
  await headless();
  process.exit(0);
}
await interactive();
