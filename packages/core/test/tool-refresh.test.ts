import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { justCompacted, stillTakes, ToolRefresh } from "../src/claude/tool-refresh.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let transcript: string;
let ran: string[][];
let says: string;

const tool = (name: string, ...fields: string[]) => ({
  name,
  description: `${name} it`,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
  },
});
/** How Claude Code 2.1.353 writes down the tools it sends for a conversation. */
const kept = (...tools: ReturnType<typeof tool>[]) =>
  `${JSON.stringify({
    type: "api-request-shape",
    shape: {
      system: [],
      tools: [
        { name: "Bash", description: "x", input_schema: {} },
        // One of the model's own, which has neither.
        { type: "advisor_20260301", name: "advisor", model: "x" },
        ...tools.map(({ name, description, inputSchema: { type, properties } }) => ({
          name: `mcp__devpit__${name}`,
          description,
          input_schema: { properties, type },
        })),
      ],
    },
  })}\n`;
const BOUNDARY = `${JSON.stringify({ type: "system", subtype: "compact_boundary" })}\n`;
const make = () => new ToolRefresh(join(home.home, "refreshed.json"));
const renew = (
  offered: ReturnType<typeof tool>[],
  refresh = make(),
  limit?: number,
  waited?: boolean,
) =>
  refresh.renew({
    waited,
    conversation: "c1",
    transcript,
    offered,
    limit,
    bin: "claude",
    sources: "user",
    spawn: async (cmd) => {
      ran.push(cmd);
      return Bun.spawn(["sh", "-c", says], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    },
  });

beforeEach(async () => {
  home = await tempHome("dpn-refresh-");
  transcript = join(home.home, "c1.jsonl");
  ran = [];
  says = `echo '${BOUNDARY.trim()}'`;
});
afterEach(() => home.cleanup());

describe("a conversation begun with other tools", () => {
  test("is compacted once when one of its tools changed, so the CLI takes the new ones", async () => {
    await writeFile(transcript, kept(tool("reply", "text"), tool("agent_create", "name")));
    const now = [tool("reply", "text"), tool("agent_create", "name", "scope")];
    expect(await renew(now)).toBe(true);
    expect(ran).toHaveLength(1);
    const cmd = ran[0] ?? [];
    expect(cmd.slice(0, 5)).toEqual(["claude", "-p", "/compact", "--resume", "c1"]);
    // It can do nothing but tell its summary.
    expect(cmd[cmd.indexOf("--tools") + 1]).toBe("");
    expect(cmd).toContain("--strict-mcp-config");
    // The CLI still shows the old ones: not again for the same tools, not even by the next node.
    expect(await renew(now)).toBe(false);
    expect(ran).toHaveLength(1);
    expect(await renew([tool("reply", "text", "more")])).toBe(true);
  });

  test("while somebody waits, only a change that would make its calls wrong compacts it", async () => {
    await writeFile(transcript, kept(tool("reply", "text")));
    const more = [{ ...tool("reply", "text", "more"), description: "other words" }];
    expect(await renew(more, make(), undefined, true)).toBe(false);
    expect(ran).toEqual([]);
    expect(await renew([tool("reply", "words")], make(), undefined, true)).toBe(true);
    // Nobody waits: it takes the small one too.
    expect(await renew(more)).toBe(true);
  });

  test("a call that was right stays right only if nothing it may hold is refused now", () => {
    const of = (properties: object, required: string[] = []) => ({
      ...{ type: "object", properties, required },
    });
    const text = { type: "string" };
    const kind = (...values: string[]) => of({ kind: { type: "string", enum: values } });
    expect(stillTakes(of({ a: text }), of({ a: { ...text, description: "x" }, b: text }))).toBe(
      true,
    );
    expect(stillTakes(kind("a"), kind("a", "b"))).toBe(true);
    expect(stillTakes(kind("a", "b"), kind("a"))).toBe(false);
    expect(stillTakes(of({ a: text }), kind("a"))).toBe(false);
    expect(stillTakes(of({ kind: text }), kind("a"))).toBe(false);
    expect(stillTakes(of({ a: text }), of({ a: text }, ["a"]))).toBe(false);
    expect(stillTakes(of({ a: text }), of({ a: { type: "number" } }))).toBe(false);
    const all = (items: object) => of({ list: { type: "array", items } });
    expect(stillTakes(all(kind("a")), all(kind("a", "b")))).toBe(true);
    expect(stillTakes(all(text), all({ type: "number" }))).toBe(false);
  });

  test("one compacted with no call since is known, and stopping it is no failure", async () => {
    const call = `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 9 } } })}\n`;
    await writeFile(transcript, call + BOUNDARY);
    expect(await justCompacted(transcript)).toBe(true);
    await appendFile(transcript, call);
    expect(await justCompacted(transcript)).toBe(false);
    expect(await justCompacted(join(home.home, "none.jsonl"))).toBe(false);
    says = "exit 1";
    const refresh = make();
    const input = { conversation: "c1", transcript, offered: [], limit: 1, bin: "claude" };
    const stopped = () => true;
    const spawn = async (cmd: string[]) => {
      ran.push(cmd);
      return Bun.spawn(["sh", "-c", says], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    };
    expect(await refresh.renew({ ...input, sources: "user", stopped, spawn })).toBe(false);
    says = `echo '${BOUNDARY.trim()}'`;
    expect(await refresh.renew({ ...input, sources: "user", spawn })).toBe(true);
  });

  test("goes on as it is when none changed, whatever is new or gone", async () => {
    await writeFile(transcript, kept(tool("reply", "text"), tool("old", "x")));
    expect(await renew([tool("reply", "text"), tool("new", "x")])).toBe(false);
    // Nothing is kept from before it was last compacted.
    await appendFile(transcript, kept(tool("reply", "other")) + BOUNDARY);
    expect(await renew([tool("reply", "text")])).toBe(false);
    // Nor of a CLI that writes none down, or of a conversation that is not there.
    await writeFile(transcript, `${JSON.stringify({ type: "user" })}\nnot json\n`);
    expect(await renew([tool("reply", "text")])).toBe(false);
    transcript = join(home.home, "none.jsonl");
    expect(await renew([tool("reply", "text")])).toBe(false);
    expect(ran).toEqual([]);
  });

  test("is compacted once it holds more than its turn may take on, counted since the last time", async () => {
    const answer = (tokens: number) =>
      `${JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: tokens - 30,
            cache_creation_input_tokens: 20,
          },
        },
      })}\n`;
    const same = [tool("reply", "text")];
    await writeFile(transcript, kept(...same) + answer(150_001) + answer(150_000));
    expect(await renew(same, make(), 150_000)).toBe(false);
    // One with no limit goes on, whatever it holds.
    await appendFile(transcript, answer(400_000));
    expect(await renew(same)).toBe(false);
    expect(ran).toEqual([]);
    expect(await renew(same, make(), 150_000)).toBe(true);
    await appendFile(transcript, BOUNDARY);
    expect(await renew(same, make(), 150_000)).toBe(false);
    expect(ran).toHaveLength(1);
  });

  test("a long one that could not be compacted is not tried again at each turn", async () => {
    await writeFile(
      transcript,
      `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 200_000 } } })}\n`,
    );
    says = "echo '{}'; exit 1";
    const refresh = make();
    expect(await renew([], refresh, 150_000)).toBe(false);
    expect(await renew([], refresh, 150_000)).toBe(false);
    expect(ran).toHaveLength(1);
  });

  test("goes on as it is when it cannot be compacted, and is tried again the next time", async () => {
    await writeFile(transcript, kept(tool("reply", "text")));
    says = "echo '{}'; exit 1";
    expect(await renew([tool("reply", "more")])).toBe(false);
    expect(await renew([tool("reply", "more")])).toBe(false);
    expect(ran).toHaveLength(2);
  });
});
