import { appendFileSync, readFileSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A server of the fake CLI's own, as Claude Code would have it. */
export type FakeServer = {
  name: string;
  status?: "connected" | "failed" | "needs-auth" | "pending";
  /** Connects after the CLI was asked this many times. */
  after?: number;
  /** The one that keeps this one hidden while it is there. */
  hiddenBy?: string;
  tools?: { name: string; annotations?: { readOnly?: true; destructive?: true } }[];
};
export type FakePlan = {
  servers: FakeServer[];
  /** What it calls once it is told something, in order. */
  /** `gives` is what the tool answers, an error when it `fails`. */
  calls?: { tool: string; server?: string; args?: object; gives?: string; fails?: boolean }[];
  /** The tools the operator's own rules let run. */
  rules?: string[];
  /** An older CLI, which answers no question about its servers. */
  mute?: true;
};

/**
 * A fake Claude Code with MCP servers of its own, for a turn: it answers `mcp_status`, leaves
 * out what its settings deny, and before each call runs the hook its settings name, as
 * `dontAsk` does: a hook's no wins, then its yes, then the rules. What ran is one line each of
 * `calls.log`; each start, one of `starts.log`.
 */
export async function connectorCli(dir: string, plan: FakePlan): Promise<string> {
  await writeFile(join(dir, "plan.json"), JSON.stringify(plan));
  const bin = join(dir, "claude-connectors");
  await writeFile(bin, `#!/bin/sh\nexec ${process.execPath} ${import.meta.path} ${dir} "$@"\n`);
  await chmod(bin, 0o755);
  return bin;
}

async function run(dir: string, args: string[]): Promise<void> {
  const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")) as FakePlan;
  const value = (name: string) => args[args.indexOf(name) + 1] ?? "";
  const raw = value("--settings");
  const settings = JSON.parse(raw.startsWith("{") ? raw : readFileSync(raw, "utf8"));
  const given = Object.keys(JSON.parse(readFileSync(value("--mcp-config"), "utf8")).mcpServers);
  const denied = (settings.deniedMcpServers ?? []).map((s: { serverName: string }) => s.serverName);
  const strict = args.includes("--strict-mcp-config");
  appendFileSync(join(dir, "starts.log"), `${JSON.stringify({ strict, denied })}\n`);
  const waits = process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS ?? "";
  appendFileSync(join(dir, "waits.log"), `${waits}\n`);
  const names = plan.servers.map((s) => s.name).filter((name) => !denied.includes(name));
  const own = strict
    ? []
    : plan.servers.filter((s) => names.includes(s.name) && !names.includes(s.hiddenBy ?? ""));
  let asked = 0;
  const now = () => [
    ...given.map((name) => ({ name, status: "connected", tools: [], config: { url: "x" } })),
    ...own.map((s) => ({
      name: s.name,
      status: s.after !== undefined && asked <= s.after ? "pending" : (s.status ?? "connected"),
      tools: s.after !== undefined && asked <= s.after ? [] : (s.tools ?? []),
      config: { url: "https://x.example", headers: { Authorization: "Bearer hidden-key" } },
    })),
  ];
  const say = (what: object) => console.log(JSON.stringify(what));
  const work = async (text: string) => {
    appendFileSync(join(dir, "told.log"), `${text}\n`);
    say({
      type: "system",
      subtype: "init",
      session_id: "conn-1",
      permissionMode: "dontAsk",
      tools: ["ToolSearch"],
      mcp_servers: now().map(({ name, status }) => ({ name, status })),
    });
    for (const [i, call] of (plan.calls ?? []).entries()) {
      const input = call.args ?? {};
      const block = { type: "tool_use", id: `tu${i}`, name: call.tool, input };
      say({ type: "assistant", message: { content: [block] } });
      if (call.tool.startsWith("mcp__devpit__")) {
        const { devpit } = JSON.parse(readFileSync(value("--mcp-config"), "utf8")).mcpServers;
        const ask = async (method: string, params: object) => {
          const answer = await fetch(devpit.url, {
            method: "POST",
            headers: { ...devpit.headers, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: i, method, params }),
          });
          return (await answer.json()) as { result?: Record<string, unknown>; error?: object };
        };
        const { result: has } = await ask("tools/list", {});
        appendFileSync(join(dir, "offered.log"), `${JSON.stringify(has?.tools)}\n`);
        const name = call.tool.slice("mcp__devpit__".length);
        const { result, error } = await ask("tools/call", {
          name,
          arguments: input,
          _meta: { "claudecode/toolUseId": `tu${i}` },
        });
        appendFileSync(join(dir, "results.log"), `${JSON.stringify(result ?? error)}\n`);
        const { content = "no such tool", isError = true } = result ?? {};
        const told = { type: "tool_result", tool_use_id: `tu${i}`, content, is_error: isError };
        say({ type: "user", message: { content: [told] } });
        continue;
      }
      let said: { permissionDecision?: string; permissionDecisionReason?: string } = {};
      for (const { matcher, hooks } of settings.hooks?.PreToolUse ?? []) {
        if (!new RegExp(matcher).test(call.tool)) continue;
        const hook = Bun.spawn(["sh", "-c", hooks[0].command], {
          stdin: new Response(
            JSON.stringify({
              tool_name: call.tool,
              tool_input: input,
              ...(call.server ? { mcp_server: { name: call.server } } : {}),
            }),
          ),
          stdout: "pipe",
          stderr: "ignore",
        });
        const out = await new Response(hook.stdout).text();
        if ((await hook.exited) === 2) said = { permissionDecision: "deny" };
        else if (out) said = JSON.parse(out).hookSpecificOutput;
      }
      const allowed =
        said.permissionDecision === "allow" ||
        (said.permissionDecision === undefined && (plan.rules ?? []).includes(call.tool));
      if (allowed) appendFileSync(join(dir, "calls.log"), `${call.tool}\n`);
      const content = allowed
        ? (call.gives ?? "done")
        : (said.permissionDecisionReason ?? "denied");
      appendFileSync(join(dir, "results.log"), `${content}\n`);
      const is_error = !allowed || call.fails === true;
      const result = { type: "tool_result", tool_use_id: `tu${i}`, content, is_error };
      say({ type: "user", message: { content: [result] } });
    }
    say({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      session_id: "conn-1",
    });
  };
  let working: Promise<void> | undefined;
  let left = "";
  for await (const chunk of Bun.stdin.stream()) {
    left += new TextDecoder().decode(chunk);
    for (let at = left.indexOf("\n"); at >= 0; at = left.indexOf("\n")) {
      const line = JSON.parse(left.slice(0, at));
      left = left.slice(at + 1);
      if (line.type === "control_request" && !plan.mute) {
        asked++;
        const response = { mcpServers: now() };
        const { request_id } = line;
        say({ type: "control_response", response: { subtype: "success", request_id, response } });
      } else if (line.type === "user") working ??= work(line.message.content[0].text);
    }
  }
  await working;
}

if (import.meta.main) await run(process.argv[2] ?? "", process.argv.slice(3));
