import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A fake CLI that speaks the Agent Client Protocol, as OpenCode 2.6 does, by $FAKE_ACP_MODE:
 * answer (default), silent, die, own (runs a tool of its own), refused (tries one and fails),
 * ask (asks for a permission first), old (speaks another version), other (does not know the
 * model), moded (comes in a mode of its own), untold (says no usage), key (its provider
 * refuses the key) or tools (calls one of the devpit's). Each message goes to $FAKE_ACP_LOG.
 */
export async function fakeAcp(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "acp-cli");
  await writeFile(path, `#!${process.execPath}\n(${app.toString()})();\n`);
  await chmod(path, 0o755);
  return path;
}

async function app() {
  const { appendFileSync, existsSync, readFileSync } = require("node:fs");
  const { FAKE_ACP_MODE: mode, FAKE_ACP_LOG: log = "" } = process.env;
  const say = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const known = `${log}.sessions`;
  let session = "";
  let current = mode === "moded" ? "build" : "devpit";
  const update = (told: object) =>
    say({ method: "session/update", params: { sessionId: session, update: told } });
  const configOptions = () => [
    { id: "mode", currentValue: current, options: [{ value: "build" }, { value: "devpit" }] },
    {
      id: "model",
      currentValue: mode === "other" ? "x/else" : "fake/m",
      options: [{ value: mode === "other" ? "x/else" : "fake/m" }],
    },
  ];
  let prompt = 0;
  const finish = () => {
    const chunk = (messageId: string, text: string) =>
      update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    if (mode === "tools") chunk("m0", "Let me look.");
    const call = (name: string, status: string, text = "", rawInput: object = { a: 1 }) =>
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        title: name,
        name,
        status,
        rawInput,
        content: text ? [{ type: "content", content: { type: "text", text } }] : [],
      });
    if (mode === "tools") {
      // Shown while the model still writes it.
      call("devpit_hello", "pending", "", {});
      call("devpit_hello", "in_progress");
      call("devpit_hello", "completed", "hello from mcp");
    }
    if (mode === "own" || mode === "refused") call("shell", "in_progress");
    if (mode === "own") call("shell", "completed", "uid=0");
    if (mode === "refused") call("shell", "failed", "No tool named shell");
    if (mode === "key") {
      const message = "401 Unauthorized: key sk-acp-test-key is not valid";
      return say({ id: prompt, error: { code: -32603, message } });
    }
    chunk("m1", "Hel");
    chunk("m1", "lo");
    update({ sessionUpdate: "usage_update", used: 14, size: 1000 });
    const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 16, cachedReadTokens: 4 };
    say({
      id: prompt,
      result: { stopReason: "end_turn", ...(mode === "untold" ? {} : { usage }) },
    });
  };
  for await (const line of console) {
    if (!line) continue;
    appendFileSync(log, `${line}\n`);
    const { id, method, params } = JSON.parse(line);
    const answer = (result: object) => say({ id, result });
    if (method === "initialize") {
      console.log("not JSON");
      answer({
        protocolVersion: mode === "old" ? 2 : 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      });
    } else if (method === "session/new" || method === "session/resume") {
      const kept = existsSync(known) ? readFileSync(known, "utf8") : "";
      if (method === "session/resume" && !kept.includes(params.sessionId)) {
        say({ id, error: { code: -32002, message: "Session not found" } });
        continue;
      }
      session = params.sessionId ?? crypto.randomUUID();
      appendFileSync(known, `${session}\n`);
      answer({ sessionId: session, configOptions: configOptions() });
    } else if (method === "session/set_config_option") {
      current = params.value;
      answer({ configOptions: configOptions() });
    } else if (method === "session/prompt") {
      prompt = id;
      if (mode === "die") process.exit(3);
      if (mode === "ask") {
        const options = [
          { optionId: "yes", kind: "allow_once" },
          { optionId: "no", kind: "reject_once" },
        ];
        say({ id: 900, method: "session/request_permission", params: { options } });
      } else if (mode !== "silent") finish();
    } else if (id === 900) finish();
  }
}
