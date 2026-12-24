import { describe, expect, test } from "bun:test";
import { CARRIED_CHARS, decodeCloudToNode } from "@devpit/protocol";
import messages from "./fixtures/messages.json";

const turn = {
  v: 1,
  type: "turn.start",
  id: "m1",
  turnId: "t1",
  agent: { id: "a1", type: "normal", name: "Ana", prompt: "Help.", cli: "codex" },
  input: { source: "operator", text: "Go on." },
};
const ok = (message: unknown) => decodeCloudToNode(JSON.stringify(message)).ok;

describe("engines (since 1.2)", () => {
  test("a turn may carry what was said on another CLI, up to its size", () => {
    expect(ok({ ...turn, carried: { text: "x".repeat(CARRIED_CHARS), outside: false } })).toBe(
      true,
    );
    expect(ok({ ...turn, carried: { text: "x".repeat(CARRIED_CHARS + 1) } })).toBe(false);
    expect(ok({ ...turn, carried: { text: "" } })).toBe(false);
  });

  test("a NanoBot's run may name its CLI, and one that does not is what it was", () => {
    const { cli: _, ...run } = messages.cloudToNode["nanobot.start"];
    expect(ok(run)).toBe(true);
    expect(ok({ ...run, cli: "codex" })).toBe(true);
    expect(ok({ ...run, cli: "other" })).toBe(false);
  });

  test("a turn on OpenCode names its model with its provider", () => {
    const on = (model: string) => ({ ...turn, agent: { ...turn.agent, cli: "opencode", model } });
    expect(ok(on("openrouter/some/model:free"))).toBe(true);
    expect(ok(on("--flag/m"))).toBe(false);
  });
});
