import { describe, expect, test } from "bun:test";
import {
  cloudMemoryArgs,
  decodeCloudToNode,
  decodeNodeToCloud,
  isCloudMemoryTool,
  MEMORY_BLOCK_CHARS,
  memoryBlock,
  memoryReviewed,
  memorySummarize,
  memorySummarized,
  parseWith,
  TOOLS,
} from "@devpit/protocol";

const turnStart = {
  v: 1,
  type: "turn.start",
  id: "m1",
  turnId: "t1",
  agent: { id: "a1", type: "normal", name: "Ana", prompt: "Help." },
  input: { source: "operator", text: "Where do we deploy from?" },
};
const sessionStart = {
  v: 1,
  type: "session.start",
  id: "m2",
  sessionId: "s1",
  agentId: "a1",
  taskId: "k1",
  folder: "/home/op/work/app",
  brief: "Fix the build.",
};
const toolCall = {
  v: 1,
  type: "tool.call",
  id: "c1",
  process: { category: "normal", agentId: "a1", turnId: "t1" },
  tool: "memory_save",
  args: { content: "Deploys go from main.", category: "decision", scope: "agent" },
};

describe("memory kept by the cloud (since 1.2)", () => {
  test("turn.start and session.start carry what they start with", () => {
    const memory = { always: "- Answer in Portuguese.", fresh: "What you remember: …" };
    for (const [start, decode] of [
      [turnStart, decodeCloudToNode],
      [sessionStart, decodeCloudToNode],
    ] as const) {
      const decoded = decode(JSON.stringify({ ...start, memory }));
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect((decoded.message as { memory?: unknown }).memory).toEqual(memory);
    }
  });

  test("a start without memory is what it was", () => {
    expect(decodeCloudToNode(JSON.stringify(turnStart)).ok).toBe(true);
    expect(decodeCloudToNode(JSON.stringify(sessionStart)).ok).toBe(true);
  });

  test("each part of the block keeps to its size", () => {
    for (const [part, most] of Object.entries(MEMORY_BLOCK_CHARS)) {
      expect(parseWith(memoryBlock, { [part]: "x".repeat(most) }).ok).toBe(true);
      expect(parseWith(memoryBlock, { [part]: "x".repeat(most + 1) }).ok).toBe(false);
    }
  });

  test("tool.call says what the node knows of a memory call's caller", () => {
    const decoded = decodeNodeToCloud(
      JSON.stringify({ ...toolCall, memory: { outside: false, project: true } }),
    );
    expect(decoded.ok).toBe(true);
    if (decoded.ok && decoded.message.type === "tool.call")
      expect(decoded.message.memory).toEqual({ outside: false, project: true });
    expect(decodeNodeToCloud(JSON.stringify(toolCall)).ok).toBe(true);
    expect(decodeNodeToCloud(JSON.stringify({ ...toolCall, memory: { outside: "no" } })).ok).toBe(
      false,
    );
  });

  test("a compacted conversation is a turn event", () => {
    for (const event of [{ kind: "compacted" }, { kind: "compacted", trigger: "auto" }]) {
      const decoded = decodeNodeToCloud(
        JSON.stringify({ v: 1, type: "turn.event", id: "e1", turnId: "t1", seq: 3, event }),
      );
      expect(decoded.ok).toBe(true);
    }
    expect(
      decodeNodeToCloud(
        JSON.stringify({
          v: 1,
          type: "turn.event",
          id: "e1",
          turnId: "t1",
          seq: 3,
          event: { kind: "compacted", trigger: "later" },
        }),
      ).ok,
    ).toBe(false);
  });
});

describe("the memory tools' args when the cloud answers them", () => {
  test("are those of TOOLS, and more", () => {
    for (const name of Object.keys(cloudMemoryArgs)) {
      expect(isCloudMemoryTool(name)).toBe(true);
      const base = TOOLS[name as keyof typeof TOOLS].args.shape;
      const wider = cloudMemoryArgs[name as keyof typeof cloudMemoryArgs].shape;
      for (const key of Object.keys(base)) expect(Object.keys(wider)).toContain(key);
    }
    expect(isCloudMemoryTool("delegate")).toBe(false);
  });

  test("a save takes a title, search words, a quote and how to do something", () => {
    const save = cloudMemoryArgs.memory_save.safeParse({
      content: "Run the tests with bun test.",
      category: "howto",
      scope: "project",
      title: "Running the tests",
      keywords: ["tests", "testes", "bun"],
      quote: "always run\nthe tests with bun",
    });
    expect(save.success).toBe(true);
    expect(TOOLS.memory_save.args.safeParse({ ...save.data, category: "howto" }).success).toBe(
      false,
    );
  });

  test("refuses what does not fit", () => {
    const base = { content: "x", category: "fact", scope: "agent" };
    const bad = [
      { title: "a".repeat(121) },
      { title: "two\nlines" },
      { keywords: Array.from({ length: 13 }, (_, i) => `w${i}`) },
      { keywords: ["k".repeat(41)] },
      { keywords: [""] },
      { quote: "q".repeat(501) },
      { quote: "with \u001b escape" },
      { quote: "" },
    ];
    for (const more of bad)
      expect(cloudMemoryArgs.memory_save.safeParse({ ...base, ...more }).success).toBe(false);
  });

  test("memory_context opens one memory by id", () => {
    expect(cloudMemoryArgs.memory_context.safeParse({ id: "mem_01" }).success).toBe(true);
    expect(cloudMemoryArgs.memory_context.safeParse({ id: "../x" }).success).toBe(false);
  });
});

describe("summaries (since 1.2)", () => {
  const order = {
    v: 1,
    type: "memory.summarize",
    id: "o1",
    summaryId: "s1",
    model: "claude-haiku-4-5",
    said: [{ by: "operator", text: "Deploy from main." }],
  };

  test("an order without a language is in English", () => {
    const parsed = parseWith(memorySummarize, order);
    expect(parsed.ok && parsed.value.lang).toBe("en");
  });

  test("an order holds some of what was said, each within its size", () => {
    expect(parseWith(memorySummarize, { ...order, said: [] }).ok).toBe(false);
    const many = Array.from({ length: 61 }, () => ({ by: "agent", text: "ok" }));
    expect(parseWith(memorySummarize, { ...order, said: many }).ok).toBe(false);
    const long = [{ by: "agent", text: "x".repeat(4001) }];
    expect(parseWith(memorySummarize, { ...order, said: long }).ok).toBe(false);
    expect(parseWith(memorySummarize, { ...order, said: [{ by: "nanobot", text: "x" }] }).ok).toBe(
      false,
    );
  });

  test("the answer is a summary or an error", () => {
    const done = { v: 1, type: "memory.summarized", id: "d1", summaryId: "s1", durationMs: 5 };
    expect(
      parseWith(memorySummarized, { ...done, status: "ok", summary: "Deploy: main." }).ok,
    ).toBe(true);
    expect(
      parseWith(memorySummarized, {
        ...done,
        status: "error",
        error: { code: "limit", message: "Full." },
      }).ok,
    ).toBe(true);
    expect(
      parseWith(memorySummarized, { ...done, status: "ok", summary: "x".repeat(2001) }).ok,
    ).toBe(false);
  });
});

describe("reviews (since 1.2)", () => {
  const done = { v: 1, type: "memory.reviewed", id: "d1", reviewId: "r1", durationMs: 5 };
  const one = { refs: ["r1"], category: "fact", content: "Deploys go from main." };

  test("a proposal names what it rests on, and is of a kind that is learned", () => {
    const answer = (proposal: object) =>
      parseWith(memoryReviewed, { ...done, status: "ok", proposals: [proposal] }).ok;
    expect(answer(one)).toBe(true);
    expect(answer({ ...one, refs: [] })).toBe(false);
    expect(answer({ ...one, refs: ["../x"] })).toBe(false);
    expect(answer({ ...one, category: "decision" })).toBe(false);
    expect(answer({ ...one, content: "x".repeat(2001) })).toBe(false);
  });
});
