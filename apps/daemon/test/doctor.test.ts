import { expect, test } from "bun:test";
import { checkCodex } from "../src/commands/doctor.ts";

const codex = (version: string, supported = true) =>
  checkCodex({
    name: "codex",
    installed: true,
    path: "/bin/codex",
    version,
    ...(supported
      ? { engine: { nanobots: true, sessions: false, effort: false, cliServers: false } }
      : {}),
  });

test("a Codex newer than the tested ones is warned of and blocks nothing", () => {
  expect(codex("0.177.4")).toMatchObject({ ok: true });
  const newer = codex("99.0.0");
  expect(newer).toMatchObject({ ok: false, required: false });
  expect(newer.detail).toContain("newer than");
  expect(newer.fix).toContain("agents still run on it");
  expect(codex("0.1.0", false).fix).toContain("or newer: update it");
});
