import { expect, test } from "bun:test";
import { Approvals } from "../src/approvals.ts";
import { HiddenValues } from "../src/hide-values.ts";
import { forwardThrough } from "../src/mcp/forward.ts";

const KEY = "made-up-key-1234567890";
const kept = async () => new HiddenValues([KEY]);

test("a key kept here leaves in no argument of a tool the cloud answers", async () => {
  const sent: unknown[] = [];
  const connection = {
    online: true,
    request: async (message: unknown) => {
      sent.push(message);
      return { type: "tool.result", ok: true, content: [] };
    },
  } as never;
  const call = {
    identity: { category: "technical", accountId: "acc", agentId: "a1" },
    tool: "task_report",
    args: { text: `The key is ${KEY}.`, parts: [{ [KEY]: KEY }] },
    memory: { said: KEY },
  } as never;
  await forwardThrough(connection, kept)(call, 1000);
  expect(JSON.stringify(sent)).not.toContain(KEY);
  expect(sent).toMatchObject([{ args: { text: "The key is ***." } }]);
});

test("a call whose arguments hold one is not told to the cloud to be approved", async () => {
  const sent: unknown[] = [];
  const node = {
    onWelcome() {},
    on() {},
    send: (message: unknown) => sent.push(message),
    cloudCan: () => true,
    connection: { online: true },
  } as never;
  const at = `${process.env.TMPDIR ?? "/tmp"}/kept-out-${crypto.randomUUID()}`;
  const approvals = new Approvals({
    node,
    nodeId: "n1",
    path: at,
    keysPath: `${at}-k`,
    kept,
    waitMs: 50,
  });
  const call = { agentId: "a1", taskId: "t1", turnId: "u1", server: "notes", tool: "add" };
  const permit = await approvals.permit({ ...call, args: { text: KEY } });
  expect(permit).toMatchObject({ ok: false, message: expect.stringContaining("hold a key") });
  expect(sent).toEqual([]);
  await approvals.permit({ ...call, args: { text: "a note" } });
  expect(sent).toHaveLength(1);
});
