import { describe, expect, test } from "bun:test";
import {
  decodeCloudToNode,
  decodeNodeToCloud,
  isToolName,
  NANOBOT_ITEMS_BYTES,
  NANOBOT_LIMITS,
  NANOBOT_TOOLS,
} from "@devpit/protocol";
import messages from "./fixtures/messages.json";

const start = messages.cloudToNode["nanobot.start"];
const done = messages.nodeToCloud["nanobot.done"];
const cloud = (more: object) => decodeCloudToNode(JSON.stringify({ ...start, ...more }));
const node = (more: object) => decodeNodeToCloud(JSON.stringify({ ...done, ...more }));

describe("NanoBots (since 1.2)", () => {
  test("a run carries at most 50 items and 256 KB of them, counted in bytes", () => {
    expect(cloud({})).toMatchObject({ ok: true });
    expect(cloud({ items: Array(51).fill("x") })).toMatchObject({ ok: false });
    const letters = (n: number, letter: string) => cloud({ items: [letter.repeat(n)] });
    expect(letters(NANOBOT_ITEMS_BYTES - 4, "a")).toMatchObject({ ok: true });
    expect(letters(NANOBOT_ITEMS_BYTES - 3, "a")).toMatchObject({ ok: false });
    expect(letters(NANOBOT_ITEMS_BYTES / 2, "\u00e9")).toMatchObject({ ok: false });
  });

  test("a result's fields are plain names, so none passes for another key", () => {
    const fields = (name: string) => cloud({ fields: [{ name, about: "x" }] });
    expect(fields("due_date")).toMatchObject({ ok: true });
    for (const name of ["__proto__", "Amount", "a b", "", "9x"])
      expect(fields(name)).toMatchObject({ ok: false });
    const item = (item: object) =>
      node({ outcome: { kind: "result", summary: "", items: [item] } });
    expect(item({ amount: "1" })).toMatchObject({ ok: true });
    expect(item({ amount: 1 })).toMatchObject({ ok: false });
    expect(item({ "a b": "1" })).toMatchObject({ ok: false });
  });

  test("an outcome is a result or a question, nothing else", () => {
    expect(node({ outcome: { kind: "ask", question: "Which?", options: ["a"] } })).toMatchObject({
      ok: true,
    });
    for (const outcome of [{ kind: "run", command: "ls" }, { kind: "ask" }, "done"])
      expect(node({ outcome })).toMatchObject({ ok: false });
  });

  const services = {
    name: "composio",
    url: "https://agents.devpit.app/relay/nanobots/composio",
    token: "t".repeat(32),
    tools: ["GMAIL_FETCH_EMAILS"],
  };

  test("a run brings the tools it may use, and one without them has none", () => {
    expect(cloud({})).toMatchObject({ ok: true });
    for (const tools of [
      {},
      { web: true },
      { web: true, since: "2026-12-12T00:00:00Z" },
      { services },
      // Refused by the node, which says why: a message that cannot be read is never answered.
      { web: true, services },
    ])
      expect(cloud({ tools })).toMatchObject({ ok: true, message: { tools } });
    for (const tools of [
      { web: "yes" },
      { web: false },
      { web: true, since: "yesterday" },
      { services: { ...services, tools: [] } },
      { services: { ...services, tools: Array(41).fill("A") } },
      { services: { ...services, tools: ["a tool"] } },
      { services: { ...services, token: "short" } },
      { services: { ...services, name: "devpit" } },
      { services: { ...services, url: "https://user:pass@agents.devpit.app/mcp" } },
    ])
      expect(cloud({ tools })).toMatchObject({ ok: false });
  });

  test("a run's limits stay in their range, and those left out are the node's", () => {
    expect(cloud({ limits: { calls: 5 } })).toMatchObject({ ok: true });
    expect(cloud({ limits: NANOBOT_LIMITS })).toMatchObject({ ok: true });
    for (const limits of [{ calls: 0 }, { calls: 61 }, { seconds: 601 }, { tokens: 500_001 }])
      expect(cloud({ limits })).toMatchObject({ ok: false });
  });

  test("the end of a run says what it called and which limit it came to, no more", () => {
    const calls = [{ tool: "web_search", ok: 3, failed: 1 }];
    expect(node({ reached: ["calls"], calls })).toMatchObject({ ok: true });
    expect(node({ reached: ["money"] })).toMatchObject({ ok: false });
    const told = node({ calls: [{ ...calls[0], args: { query: "private" } }] });
    expect(JSON.stringify(told)).not.toContain("private");
  });

  test("no session has the agents' tools, and they take nothing they do not name", () => {
    for (const [name, tool] of Object.entries(NANOBOT_TOOLS)) {
      expect(isToolName(name)).toBe(true);
      expect((tool.categories as readonly string[]).includes("session")).toBe(false);
      expect(tool.args.safeParse({ extra: 1 }).success).toBe(false);
    }
    const propose = (reads: object[]) =>
      NANOBOT_TOOLS.nanobot_propose.args.safeParse({ name: "n", instruction: "i", reads }).success;
    const read = { connectionId: "c1", tool: "GMAIL_FETCH" };
    expect(propose([read])).toBe(true);
    expect(propose([])).toBe(false);
    expect(propose([{ ...read, args: { q: "x".repeat(8000) } }])).toBe(false);
  });
});
