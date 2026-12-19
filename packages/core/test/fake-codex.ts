import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A fake `codex` for tests: answers as `codex app-server` 0.177.4 does, by
 * $FAKE_CODEX_MODE: answer (default), silent, die, loose (a computer's own rule turned the
 * shell on), hidden (one did, and its settings do not say so), ruled (a company's rules are on
 * the computer), other (picks a model that is not in its list), foreign (a server nobody gave
 * it), shell (runs a command) or ask (asks for an approval first). Each message it is sent goes to $FAKE_CODEX_LOG, and so do the conversations it keeps. It knows the
 * models in $FAKE_CODEX_MODELS.
 */
export async function fakeCodex(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "codex");
  await writeFile(path, `#!${process.execPath}\n(${app.toString()})();\n`);
  await chmod(path, 0o755);
  return path;
}

async function app() {
  const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
  const { FAKE_CODEX_MODE: mode, CODEX_HOME: home } = process.env;
  const log = process.env.FAKE_CODEX_LOG ?? `${home}/fake.log`;
  const models = (process.env.FAKE_CODEX_MODELS ?? "m").split(",");
  if (process.argv[2] === "--version") return console.log("codex-cli 0.177.4");
  if (process.argv[2] === "debug")
    return console.log(
      JSON.stringify({
        models: models.map((slug) => ({ slug })),
      }),
    );
  const say = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const tell = (method: string, params: object) => say({ method, params });
  const known = `${log}.threads`;
  let thread = "";
  let servers: Record<string, unknown> = {};
  const item = (method: string, value: object) =>
    tell(`item/${method}`, { threadId: thread, turnId: "t", item: value });
  const finish = () => {
    item("started", { type: "agentMessage", id: "m", text: "" });
    tell("item/agentMessage/delta", { threadId: thread, delta: "Hel" });
    item("completed", { type: "agentMessage", id: "m", text: "Hello" });
    const last = { inputTokens: 14, cachedInputTokens: 4, outputTokens: 2 };
    for (const turnId of ["an earlier one", "t"])
      tell("thread/tokenUsage/updated", { threadId: thread, turnId, tokenUsage: { last } });
    tell("turn/completed", { threadId: thread, turn: { id: "t", status: "completed" } });
  };
  for await (const line of console) {
    if (!line) continue;
    appendFileSync(log, `${line}\n`);
    const { id, method, params } = JSON.parse(line);
    const answer = (result: object) => say({ id, result });
    const opened = {
      thread: { id: thread },
      model: mode === "other" ? "other" : (params?.model ?? models[0]),
      approvalPolicy: "never",
      sandbox: { type: "readOnly", networkAccess: false },
    };
    if (method === "initialize") {
      console.log("not JSON");
      answer({});
    } else if (method === "config/read") {
      const config = Bun.TOML.parse(readFileSync(`${home}/config.toml`, "utf8")) as {
        features: Record<string, boolean>;
      };
      if (mode === "loose") config.features.shell_tool = true;
      answer({ config });
    } else if (method === "configRequirements/read") {
      answer({ requirements: mode === "ruled" ? { featureRequirements: {} } : null });
    } else if (method === "experimentalFeature/list") {
      const data = [
        { name: "unified_exec", enabled: true },
        { name: "shell_tool", enabled: mode === "hidden" },
      ];
      answer({ data, nextCursor: null });
    } else if (method === "thread/start" || method === "thread/resume") {
      const kept = existsSync(known) ? readFileSync(known, "utf8") : "";
      if (method === "thread/resume" && !kept.includes(params.threadId)) {
        const message = `no rollout found for thread id ${params.threadId}`;
        say({ id, error: { code: -32600, message } });
        continue;
      }
      thread = params.threadId ?? crypto.randomUUID();
      writeFileSync(known, `${kept}${thread}\n`);
      servers = params.config.mcp_servers;
      answer({ ...opened, thread: { id: thread } });
    } else if (method === "mcpServerStatus/list") {
      const tools = { hello: {} };
      const names = [...Object.keys(servers), ...(mode === "foreign" ? ["theirs"] : [])];
      const data = names.map((name) => ({
        name,
        runtimeStatus: "connected",
        tools,
      }));
      answer({ data, nextCursor: null });
    } else if (method === "turn/start") {
      answer({ turn: { id: "t" } });
      if (mode === "die") process.exit(3);
      if (mode === "shell") item("started", { type: "commandExecution", id: "c", command: "ls" });
      if (mode === "ask") say({ id: 900, method: "item/commandExecution/requestApproval", params });
      else if (mode !== "silent") finish();
    } else if (id === 900) finish();
  }
}
