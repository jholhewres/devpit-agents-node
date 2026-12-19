import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AllowList,
  ApprovalKeys,
  Approvals,
  Clock,
  Devflow,
  DevpitNode,
  nodePaths,
  PermissionPolicy,
  Sandboxes,
  SpecialistAdmission,
  SpecialistStore,
  Specialists,
  Supervisor,
  streamLogger,
} from "@devpit/node-core";
import type { NodeToCloud, SpecialistInstall, SpecialistPackage } from "@devpit/protocol";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";
import { installGrant, installOrder, runGrant, sampleProject, testKey } from "./specialist-kit.ts";

/** A node with Specialists, its cloud and a project, all in one temporary home. */
export async function specialistBench(options: {
  env: (home: string) => Promise<Record<string, string>>;
  claude: (home: string) => Promise<string>;
  /** A cloud that knows of Specialists, unless it is said not to. */
  knows?: boolean;
  mostDisk?: number;
  devflow?: { fetch: typeof fetch; releaseKey: string };
}) {
  const home = await tempHome("dpn-spec-");
  const publisher = testKey("specialists-test");
  const signer = testKey("cloud-1");
  const cloud = new FakeCloud({
    approvalKeys: () => [signer.key],
    ...(options.knows === false ? {} : { capabilities: ["specialists"] }),
  });
  const paths = nodePaths(join(home.home, "node"));
  const project = join(home.home, "code", "shop");
  await sampleProject(project);
  const allowList = new AllowList(paths.allowlist, paths.home);
  await allowList.load();
  await allowList.add(project);
  await new ApprovalKeys(paths.approvalKeys).offer("n1", [signer.key]);
  const env = await options.env(home.home);
  const claude = await options.claude(home.home);
  const logged: string[] = [];
  const logger = streamLogger((text) => logged.push(text), "debug");
  const node = new DevpitNode({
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
    backoff: { baseMs: 20, maxMs: 50 },
  });
  const approvals = new Approvals({
    node,
    nodeId: "n1",
    path: paths.approvals,
    keysPath: paths.approvalKeys,
  });
  const runDir = join(paths.run, "specialists");
  const toolsDir = join(paths.specialists, "tools", "devflow");
  const supervisor = new Supervisor({ limit: () => 2, logger, graceMs: 500 });
  /** The service as each start of the node makes it. */
  const open = () => {
    const store = new SpecialistStore(paths.specialists, [publisher.key]);
    return new Specialists({
      node,
      store,
      admission: new SpecialistAdmission({
        store,
        approvals,
        allowList,
        permissions: new PermissionPolicy(paths.permissions),
      }),
      devflow: new Devflow({ dir: toolsDir, platform: "linux-x64", ...options.devflow }),
      sandboxes: new Sandboxes({ env }),
      supervisor,
      clock: new Clock(),
      runDir,
      reportsDir: join(paths.specialists, "reports"),
      claudeBin: () => claude,
      env,
      logger,
      ...(options.mostDisk ? { mostDisk: options.mostDisk } : {}),
    });
  };
  const specialists = open();
  await mkdir(paths.home, { recursive: true });
  await node.start();
  await until(() => node.connection.online);
  const next = async <T extends NodeToCloud["type"]>(type: T, ms = 20_000) => {
    const before = cloud.messages(type).length;
    return async () => {
      await until(() => cloud.messages(type).length > before, ms);
      return cloud.messages(type)[before] as Extract<NodeToCloud, { type: T }>;
    };
  };
  return {
    home: home.home,
    paths,
    project,
    publisher,
    signer,
    cloud,
    node,
    supervisor,
    logged,
    runDir,
    toolsDir,
    specialists,
    open,
    next,
    async install(pkg: SpecialistPackage, runtimes: string[] = [], over: object = {}) {
      const answer = await next("specialist.installed", 300_000);
      const order = installOrder(publisher, signer, pkg);
      order.approval = installGrant(signer, pkg, { runtimes });
      cloud.send({ ...order, ...over } as SpecialistInstall);
      return answer();
    },
    async start(runId: string, grant: Parameters<typeof runGrant>[2] = {}) {
      const answer = await next("specialist.done", 200_000);
      const approval = runGrant(signer, project, { runId, ...grant });
      cloud.send({ v: 1, type: "specialist.start", runId, approval, scope: { kind: "free" } });
      return answer;
    },
    async close() {
      await specialists.stopAll();
      await node.stop();
      cloud.stop();
      await home.cleanup();
    },
  };
}
