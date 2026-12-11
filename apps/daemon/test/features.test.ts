import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { AllowList, McpServer, type ProcessIdentity, textOutcome } from "@devpit/node-core";
import { tempHome } from "../../../packages/core/test/helpers.ts";
import { registerNodeTools } from "../src/features.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let list: AllowList;
let mcp: McpServer;
const forwarded: string[] = [];

const technical: ProcessIdentity = { category: "technical", accountId: "acc1", agentId: "ag1" };

beforeEach(async () => {
  tmp = await tempHome("devpit-features-");
  root = await realpath(tmp.home);
  const nodeHome = join(root, "node");
  await mkdir(join(root, "work", "app"), { recursive: true });
  await mkdir(nodeHome, { recursive: true, mode: 0o700 });
  list = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user"));
  forwarded.length = 0;
  mcp = new McpServer({
    version: "0.1.0",
    forward: async ({ tool }) => {
      forwarded.push(tool);
      return textOutcome("started");
    },
  });
  registerNodeTools(mcp, { allowList: list });
  mcp.start();
});
afterEach(async () => {
  mcp.stop();
  await tmp.cleanup();
});

async function call(name: string, args: Record<string, unknown>) {
  const response = await fetch(mcp.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${mcp.grant(technical)}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await response.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  return body.result;
}

test("session_start is refused on the node for a folder outside the allow-list", async () => {
  const outside = await call("session_start", { folder: join(root, "work", "app"), brief: "x" });
  expect(outside.isError).toBe(true);
  expect(outside.content[0]?.text).toContain("Not in the node's allow-list");
  expect(forwarded).toEqual([]);

  await list.add(join(root, "work", "app"));
  const inside = await call("session_start", {
    folder: join(root, "work", "app", "src"),
    brief: "x",
  });
  expect(inside.isError).toBe(false);
  expect(forwarded).toEqual(["session_start"]);
});

test("folders_list answers with the allowed folders", async () => {
  expect((await call("folders_list", {})).content[0]?.text).toBe(
    "No folders are allowed on this node yet.",
  );
  await list.add(join(root, "work", "app"));
  expect((await call("folders_list", {})).content[0]?.text).toBe(join(root, "work", "app"));
});
