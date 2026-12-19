import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A fake `claude` for the end-to-end test, in both shapes the node runs:
 * headless (`-p`, stream-json) calls the devpit MCP's agents_list and streams
 * the answer; interactive runs the session hooks, echoes each pasted line as
 * `GOT<<text>>` and, for `please-report`, calls the devpit MCP's report tool;
 * for `please-recall`, searches the project's memory. A headless `please-hang`
 * starts a program of its own and never answers.
 */
export async function fakeClaudeE2e(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "claude");
  const script = `#!${process.execPath}
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("2.1.345 (Claude Code)"); process.exit(0); }
if (argv[0] === "--settings" && argv[2] === "mcp") { console.log("No MCP servers configured."); process.exit(0); }
if (argv[0] === "mcp") { console.log("Checking MCP server health…\\n\\ngithub: npx server --key never-sent - ✔ Connected"); process.exit(0); }
if (argv[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "x", email: "never-read@example.com" })); process.exit(0); }
const config = await Bun.file(argv[argv.indexOf("--mcp-config") + 1]).json();
const devpit = config.mcpServers?.devpit;
async function call(name, args) {
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  let body;
  if (devpit.type === "stdio") {
    // A session's devpit MCP: the node's stdio proxy, as Claude Code runs it.
    const proxy = Bun.spawn([devpit.command, ...devpit.args], {
      env: { ...process.env, ...devpit.env },
      stdin: new TextEncoder().encode(request + "\\n"),
      stdout: "pipe",
    });
    body = JSON.parse((await new Response(proxy.stdout).text()).trim().split("\\n")[0]);
  } else {
    const res = await fetch(devpit.url, {
      method: "POST",
      headers: { ...devpit.headers, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: request,
    });
    body = await res.json();
  }
  return (body.result?.content ?? []).map((c) => c.text).join("\\n");
}
const out = (o) => console.log(JSON.stringify(o));
if (argv.includes("-p")) {
  const input = JSON.parse((await new Response(Bun.stdin.stream()).text()).split("\\n")[0]);
  out({ type: "system", subtype: "init", session_id: "cli-e2e", model: "fake", permissionMode: "dontAsk", tools: [], mcp_servers: devpit ? [{ name: "devpit", status: "connected" }] : [] });
  const said = typeof input.message.content === "string" ? input.message.content : input.message.content.map((c) => c.text ?? "").join("");
  if (said.includes("please-hang")) await Bun.spawn(["sleep", "600"]).exited;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "mcp__devpit__agents_list", input: {} }] } });
  const agents = await call("agents_list", {});
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: agents }], is_error: false }] } });
  const reply = "You said: " + said + " | agents: " + agents;
  out({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
  out({ type: "result", subtype: "success", is_error: false, result: reply, session_id: "cli-e2e", usage: { input_tokens: 3, output_tokens: 5 } });
  process.exit(0);
}
const settings = await Bun.file(argv[argv.indexOf("--settings") + 1]).json();
async function hook(event, extra = {}) {
  const command = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command;
  if (!command) return;
  const proc = Bun.spawn(["sh", "-c", command], {
    stdin: new TextEncoder().encode(JSON.stringify({
      hook_event_name: event,
      ...(process.env.FAKE_TRANSCRIPT ? { transcript_path: process.env.FAKE_TRANSCRIPT } : {}),
      ...extra,
    })),
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
}
// A Mac's terminal drops what a line has past 1024 characters, unless the program reads it raw, as the real one does.
if (process.platform === "darwin") Bun.spawnSync(["stty", "-icanon", "min", "1"], { stdin: "inherit" });
process.stdout.write("\\x1b[?2004h");
console.log("fake claude ready");
await hook("SessionStart");
let paste = null;
async function handle(text) {
  console.log("GOT<<" + text + ">>");
  if (text.includes("please-report")) console.log("REPORTED<<" + (await call("report", { status: "done", summary: "Fixed the failing test" })) + ">>");
  if (text.includes("please-recall")) console.log("RECALLED<<" + (await call("memory_search", { query: "failing test", scopes: ["project"] })).replace(/\\s+/g, " ") + ">>");
  await hook("Stop");
}
for await (const raw of console) {
  const line = String(raw);
  if (paste === null && line.includes("\\x1b[200~")) paste = [];
  if (paste !== null) {
    paste.push(line);
    if (line.includes("\\x1b[201~")) {
      const text = paste.join("\\n").replace("\\x1b[200~", "").replace("\\x1b[201~", "");
      paste = null;
      await handle(text);
    }
    continue;
  }
  if (line.trim()) await handle(line);
}
`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}
