import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryBackend, type Logger, Memory, type ProcessIdentity } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

const normal: ProcessIdentity = {
  category: "normal",
  accountId: "acc1",
  agentId: "writer",
  taskId: "t2",
  turnId: "u2",
};

test("a save refused for a full scope leaves a record", async () => {
  const dir = join(home.home, "memory");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const index: Record<string, string> = {};
  for (let i = 0; i < 5000; i++) index[`x${i}`] = "agent:writer";
  await writeFile(join(dir, "index.json"), JSON.stringify(index), { mode: 0o600 });
  const records: string[] = [];
  const logger: Logger = {
    debug() {},
    info: (m) => {
      records.push(m);
    },
    warn: (m) => {
      records.push(m);
    },
    error: (m) => {
      records.push(m);
    },
  };
  const memory = new Memory({ backend: new InMemoryBackend(), dir, logger });
  const refused = await memory.save(normal, "agent", "one more", "fact");
  expect(refused.error?.code).toBe("limit");
  expect(
    records.length,
    "devflow-hole item13-h5: full-scope refusal left no log record",
  ).toBeGreaterThan(0);
});
