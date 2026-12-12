import { describe, expect, test } from "bun:test";
import {
  decodeCloudToNode,
  decodeNodeToCloud,
  isToolName,
  NANOBOT_ITEMS_BYTES,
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

  test("the agents' tools are not offered yet, and take nothing they do not name", () => {
    for (const [name, tool] of Object.entries(NANOBOT_TOOLS)) {
      expect(isToolName(name)).toBe(false);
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
