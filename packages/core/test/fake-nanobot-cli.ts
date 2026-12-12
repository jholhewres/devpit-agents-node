import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

/**
 * Stands in for Claude Code in a NanoBot's run with tools. It connects to the
 * MCP server and asks the hook it was given, as the CLI does, and takes from the
 * file FAKE_STEPS what the model does with each message. Run by `fakeToolClaude`.
 */
export type Step =
  /** What it says it started with, in place of what it was given. */
  | { start: { tools?: string[]; servers?: string[]; mode?: string } }
  /**
   * A search of the CLI's own and the text it gives, where the line `Links: ` has
   * what was found. With `unasked` it does not ask the hook; with `untold` it says
   * what it found in the text alone.
   */
  | { search: string; query?: string; unasked?: true; untold?: true }
  /** A tool of the node's MCP server, by the name there. */
  | { call: string; args?: Record<string, unknown> }
  /** A tool the CLI was not given, which it refuses unless `ran`. */
  | { tool: string; ran?: true }
  | { spend: number }
  | { wait: number }
  | { answer: unknown };

/** An MCP answer, or a hook's, as far as this reads them. */
type Said = {
  result?: { tools?: { name: string }[]; isError?: boolean; content?: unknown };
  error?: { message: string };
  hookSpecificOutput?: { permissionDecisionReason?: string };
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const log = process.env.FAKE_CLAUDE_LOG as string;
  const after = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const file = (flag: string) => {
    const path = after(flag);
    return path ? readFileSync(path, "utf8") : "{}";
  };
  const out = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
  writeFileSync(`${log}.argv`, args.join("\n"));
  writeFileSync(`${log}.mcp.json`, file("--mcp-config"));
  writeFileSync(`${log}.settings.json`, file("--settings"));
  writeFileSync(`${log}.prompt`, file("--system-prompt-file"));
  const [server] = Object.values(JSON.parse(file("--mcp-config")).mcpServers) as {
    url: string;
    headers: Record<string, string>;
  }[];
  const hook = JSON.parse(file("--settings")).hooks?.PreToolUse?.[0]?.hooks?.[0];
  const post = async (to: { url: string; headers: Record<string, string> }, body: object) => {
    const headers = { ...to.headers, "content-type": "application/json" };
    const res = await fetch(to.url, { method: "POST", headers, body: JSON.stringify(body) });
    return (await res.json().catch(() => ({}))) as Said;
  };
  let ids = 0;
  const rpc = (method: string, params: object): Promise<Said> =>
    server ? post(server, { jsonrpc: "2.0", id: ++ids, method, params }) : Promise.resolve({});
  await rpc("initialize", { protocolVersion: "2025-06-18" });
  const listed = (await rpc("tools/list", {})).result?.tools ?? [];
  writeFileSync(`${log}.listed`, JSON.stringify(listed));
  const given = [
    ...(after("--tools") ?? "").split(",").filter(Boolean),
    ...listed.map((tool) => `mcp__run__${tool.name}`),
  ];
  const turns = JSON.parse(readFileSync(process.env.FAKE_STEPS as string, "utf8")) as Step[][];
  const begin = (start: Extract<Step, { start: unknown }>["start"] = {}) =>
    out({
      type: "system",
      subtype: "init",
      session_id: "nb",
      permissionMode: start.mode ?? "dontAsk",
      tools: start.tools ?? given,
      mcp_servers: (start.servers ?? ["run"]).map((name) => ({ name, status: "connected" })),
    });
  let messages = 0;
  const uses = (id: string, name: string, input: object, tokens = 10) =>
    out({
      type: "assistant",
      message: {
        id: `m${++messages}`,
        usage: { input_tokens: 0, cache_creation_input_tokens: tokens, output_tokens: 0 },
        content: [{ type: "tool_use", id, name, input }],
      },
    });
  const gives = (id: string, isError: boolean, content: unknown, found?: object) => {
    appendFileSync(`${log}.results`, `${JSON.stringify({ isError, content })}\n`);
    out({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content }] },
      ...(found ? { tool_use_result: found } : {}),
    });
  };
  for await (const line of console) {
    // The end of what it is told reads as an empty line.
    if (!line) break;
    appendFileSync(`${log}.said`, `${line}\n`);
    const steps = turns.shift() ?? [{ wait: 30_000 }];
    const start = steps.find((step) => "start" in step);
    begin(start && "start" in start ? start.start : undefined);
    for (const step of steps) {
      const id = `tu${++ids}`;
      if ("search" in step) {
        const { query = "x" } = step;
        uses(id, "WebSearch", { query });
        const body = { tool_name: "WebSearch", tool_use_id: id, tool_input: { query } };
        const asked = step.unasked || !hook ? {} : await post(hook, body);
        const refusal = asked.hookSpecificOutput?.permissionDecisionReason;
        const links = /^Links: (\[.*\])/.exec(step.search)?.[1];
        // As 2.1.346 does: the query again, and beside what was found the searching model's words.
        gives(
          id,
          refusal !== undefined,
          refusal ?? `Web search results for query: "${query}"\n\n${step.search}`,
          refusal === undefined && !step.untold
            ? { query, results: [{ content: JSON.parse(links ?? "[]") }, step.search] }
            : undefined,
        );
      } else if ("call" in step) {
        uses(id, `mcp__run__${step.call}`, step.args ?? {});
        const params = { name: step.call, arguments: step.args ?? {} };
        const { result, error } = await rpc("tools/call", params);
        gives(id, result?.isError ?? true, result?.content ?? error?.message ?? "refused");
      } else if ("tool" in step) {
        uses(id, step.tool, {});
        gives(id, !step.ran, step.ran ? "it ran" : `No such tool available: ${step.tool}`);
      } else if ("spend" in step) uses(id, "none", {}, step.spend);
      else if ("wait" in step) await Bun.sleep(step.wait);
      else if ("answer" in step)
        out({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "nb",
          result: typeof step.answer === "string" ? step.answer : JSON.stringify(step.answer),
          usage: { input_tokens: 2, cache_creation_input_tokens: 100, output_tokens: 10 },
          total_cost_usd: 0.001 * messages,
        });
    }
  }
}

if (import.meta.main) await main();
