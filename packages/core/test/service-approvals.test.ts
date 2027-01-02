import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Approvals, DevpitNode, nodePaths, unpair } from "@devpit/node-core";
import { type ApprovalGrant, approvalGrant } from "@devpit/protocol";
import { digestOf } from "../src/approvals.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { approvalSigner } from "./fake-connections.ts";
import { tempHome } from "./helpers.ts";

const args = { host: "api.example.com", calls: [{ method: "POST", path: "/v1/zones" }] };
const wanted = {
  agentId: "ag1",
  taskId: "t1",
  turnId: "u1",
  server: "api.example.com",
  tool: "service_call",
  args,
  service: { keyId: "act1" },
};

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let approvals: Approvals;
let knows: string[];
const signer = approvalSigner();

beforeEach(async () => {
  home = await tempHome();
  knows = ["actions.local"];
  cloud = new FakeCloud({
    get capabilities() {
      return knows;
    },
    approvalKeys: () => [signer.key],
  });
  const paths = nodePaths(join(home.home, "node"));
  node = new DevpitNode({
    paths,
    credentials: {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "x",
    },
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "studio",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  approvals = new Approvals({
    node,
    nodeId: "n1",
    path: paths.approvals,
    keysPath: paths.approvalKeys,
    waitMs: 150,
  });
  await approvals.keys.offer("n1", [signer.key]);
});
afterEach(async () => {
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

const good = {
  kind: "service",
  connection: undefined,
  host: "api.example.com",
  keyId: "act1",
  taskId: "t1",
  tool: "service_call",
  argsDigest: digestOf(args),
};
const give = async (over: object = {}) => {
  cloud.send(signer.grant({ ...good, ...over } as unknown as Partial<ApprovalGrant>));
  await Bun.sleep(60);
};
const online = async () => {
  await node.start();
  await until(() => node.connection.online);
};

test("a click lets exactly those calls out, with that key, once", async () => {
  await online();
  await give();
  expect((await approvals.permit(wanted)).ok).toBe(true);
  expect((await approvals.permit(wanted)).ok).toBe(false);
});

test("abuse case: an approval of something else lets no call of a service out", async () => {
  await online();
  for (const over of [
    { keyId: "act2" },
    { taskId: "t2" },
    { host: "api.example.org" },
    { agentId: "ag2" },
    { argsDigest: digestOf({ ...args, calls: [] }) },
    { kind: "connection", connection: "api", host: undefined, keyId: undefined },
    { kind: "cli", server: "api", host: undefined, keyId: undefined },
  ]) {
    await give(over);
    expect((await approvals.permit(wanted)).ok).toBe(false);
  }
  // Nor one of a service a connection's call.
  await give();
  const { service: _, ...connection } = wanted;
  expect((await approvals.permit({ ...connection, server: "api" })).ok).toBe(false);
});

test("abuse case: one with no digest, no task or good for more than once is no approval", () => {
  const valid = (over: object) =>
    approvalGrant.safeParse(
      signer.grant({ ...good, ...over } as unknown as Partial<ApprovalGrant>).grant,
    ).success;
  expect(valid({})).toBe(true);
  for (const over of [
    { argsDigest: undefined },
    { taskId: undefined },
    { keyId: undefined },
    { uses: 5 },
  ])
    expect(valid(over)).toBe(false);
});

test("a cloud that does not know it is not asked", async () => {
  knows = [];
  await online();
  const permit = await approvals.permit(wanted);
  expect(permit).toMatchObject({ ok: false });
  expect("message" in permit && permit.message).toContain("cannot ask the operator");
});

test("unpairing erases the keys of services and what waits for the person", async () => {
  const paths = nodePaths(join(home.home, "node"));
  await mkdir(paths.actions, { recursive: true });
  await writeFile(paths.services, "{}");
  await writeFile(join(paths.actions, "a1.json"), "{}");
  await writeFile(paths.credentials, "not one this node would use");
  // A folder others may write in gives no lock, and the key goes all the same.
  await chmod(join(home.home, "node"), 0o777);
  await unpair({ paths });
  expect(existsSync(paths.services)).toBe(false);
  // The folder itself stays: the app looks at it.
  expect(await readdir(paths.actions)).toEqual([]);
});
