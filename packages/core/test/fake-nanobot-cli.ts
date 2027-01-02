import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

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
   * what it found in the text alone. With `askedFirst` its question reaches the
   * hook that many ms before its line, which then tells of `spend` tokens.
   */
  | {
      search: string;
      query?: string;
      unasked?: true;
      untold?: true;
      askedFirst?: number;
      spend?: number;
    }
  /** A tool of one of its MCP servers (the run's own when left out), by the name there. */
  | { call: string; server?: string; args?: Record<string, unknown> }
  /** Text the model writes on its way. */
  | { say: string }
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
  writeFileSync(`${log}.files`, readdirSync(process.cwd()).join("\n"));
  writeFileSync(`${log}.child`, String(process.pid));
  writeFileSync(`${log}.mcp.json`, file("--mcp-config"));
  writeFileSync(`${log}.settings.json`, file("--settings"));
  writeFileSync(
    `${log}.prompt`,
    file(
      args.includes("--system-prompt-file")
        ? "--system-prompt-file"
        : "--append-system-prompt-file",
    ),
  );
  const config = JSON.parse(file("--mcp-config")).mcpServers as Record<
    string,
    { url: string; headers: Record<string, string> }
  >;
  const [first] = Object.keys(config);
  const hook = JSON.parse(file("--settings")).hooks?.PreToolUse?.[0]?.hooks?.[0];
  const post = async (to: { url: string; headers: Record<string, string> }, body: object) => {
    const headers = { ...to.headers, "content-type": "application/json" };
    const res = await fetch(to.url, { method: "POST", headers, body: JSON.stringify(body) });
    return (await res.json().catch(() => ({}))) as Said;
  };
  let ids = 0;
  const rpc = (name: string | undefined, method: string, params: object): Promise<Said> => {
    const server = name ? config[name] : undefined;
    return server
      ? post(server, { jsonrpc: "2.0", id: ++ids, method, params })
      : Promise.resolve({});
  };
  // As the CLI does: each server it is given is asked what tools it has.
  const lists: Record<string, string[]> = {};
  for (const name of Object.keys(config)) {
    await rpc(name, "initialize", { protocolVersion: "2025-06-18" });
    lists[name] = ((await rpc(name, "tools/list", {})).result?.tools ?? []).map((t) => t.name);
  }
  writeFileSync(
    `${log}.listed`,
    JSON.stringify((first ? lists[first] : [])?.map((name) => ({ name })) ?? []),
  );
  writeFileSync(`${log}.lists`, JSON.stringify(lists));
  const given = [
    ...(after("--tools") ?? "").split(",").filter(Boolean),
    ...Object.entries(lists).flatMap(([server, names]) => names.map((n) => `mcp__${server}__${n}`)),
  ];
  const turns = JSON.parse(readFileSync(process.env.FAKE_STEPS as string, "utf8")) as Step[][];
  const begin = (start: Extract<Step, { start: unknown }>["start"] = {}) =>
    out({
      type: "system",
      subtype: "init",
      session_id: "nb",
      permissionMode: start.mode ?? "dontAsk",
      tools: start.tools ?? given,
      mcp_servers: (start.servers ?? (first ? Object.keys(config) : ["run"])).map((name) => ({
        name,
        status: "connected",
      })),
    });
  let messages = 0;
  /** All it used, by kind, as `modelUsage` tells it. */
  const all = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
  const uses = (id: string, name: string, input: object, tokens = 10) => {
    all.cacheCreationInputTokens += tokens;
    out({
      type: "assistant",
      message: {
        id: `m${++messages}`,
        usage: { input_tokens: 0, cache_creation_input_tokens: tokens, output_tokens: 0 },
        content: [{ type: "tool_use", id, name, input }],
      },
    });
  };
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
        const body = { tool_name: "WebSearch", tool_use_id: id, tool_input: { query } };
        // As the CLI does, its line first; unless it is to come in after the question.
        const line = () => uses(id, "WebSearch", { query }, step.spend);
        if (!step.askedFirst) line();
        const asking = step.unasked || !hook ? Promise.resolve({} as Said) : post(hook, body);
        if (step.askedFirst) {
          await Bun.sleep(step.askedFirst);
          line();
        }
        const asked = await asking;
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
        const server = step.server ?? "run";
        uses(id, `mcp__${server}__${step.call}`, step.args ?? {});
        const params = { name: step.call, arguments: step.args ?? {} };
        const { result, error } = await rpc(server, "tools/call", params);
        gives(id, result?.isError ?? true, result?.content ?? error?.message ?? "refused");
      } else if ("say" in step) {
        all.cacheCreationInputTokens += 10;
        out({
          type: "assistant",
          message: {
            id: `m${++messages}`,
            usage: { input_tokens: 0, cache_creation_input_tokens: 10, output_tokens: 0 },
            content: [{ type: "text", text: step.say }],
          },
        });
      } else if ("tool" in step) {
        uses(id, step.tool, {});
        gives(id, !step.ran, step.ran ? "it ran" : `No such tool available: ${step.tool}`);
      } else if ("spend" in step) uses(id, "none", {}, step.spend);
      else if ("wait" in step) await Bun.sleep(step.wait);
      else if ("answer" in step) {
        all.inputTokens += 2;
        all.outputTokens += 10;
        all.cacheCreationInputTokens += 100;
        out({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "nb",
          result: typeof step.answer === "string" ? step.answer : JSON.stringify(step.answer),
          usage: { input_tokens: 2, cache_creation_input_tokens: 100, output_tokens: 10 },
          total_cost_usd: 0.001 * messages,
          modelUsage: { "small-1": all },
        });
      }
    }
  }
}

if (import.meta.main) await main();
