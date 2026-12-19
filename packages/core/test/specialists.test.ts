import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AllowList,
  ApprovalKeys,
  Approvals,
  type DevpitNode,
  nodePaths,
  PermissionPolicy,
  SPECIALIST_KEYS,
  SpecialistAdmission,
  SpecialistStore,
} from "@devpit/node-core";
import { signedSpecialistPackage, specialistVersion } from "@devpit/protocol";
import { tempHome } from "./helpers.ts";
import {
  installGrant,
  installOrder,
  pentest,
  runGrant,
  signedList,
  signedPackage,
  testKey,
} from "./specialist-kit.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let paths: ReturnType<typeof nodePaths>;
let store: SpecialistStore;
let admission: SpecialistAdmission;
let policy: PermissionPolicy;
let project: string;
/** What a second start of the node reads from disk. */
let open: () => SpecialistAdmission;

const publisher = testKey("specialists-test");
const cloud = testKey("cloud-1");
const stranger = testKey("specialists-test");
const FREE = { kind: "free" as const };
const code = (work: Promise<unknown>) =>
  work.then(
    () => "taken",
    (error) => error.code ?? String(error),
  );

beforeEach(async () => {
  home = await tempHome("dpn-spec-");
  paths = nodePaths(join(home.home, "node"));
  project = join(home.home, "code", "shop");
  await mkdir(join(project, "src"), { recursive: true });
  const allowList = new AllowList(paths.allowlist, paths.home);
  await allowList.load();
  expect(await allowList.add(project)).toMatchObject({ ok: true });
  await new ApprovalKeys(paths.approvalKeys).offer("n1", [cloud.key]);
  policy = new PermissionPolicy(paths.permissions);
  store = new SpecialistStore(paths.specialists, [publisher.key]);
  open = () =>
    new SpecialistAdmission({
      store: new SpecialistStore(paths.specialists, [publisher.key]),
      approvals: new Approvals({
        node: { on: () => {}, onWelcome: () => {} } as unknown as DevpitNode,
        nodeId: "n1",
        path: paths.approvals,
        keysPath: paths.approvalKeys,
      }),
      allowList,
      permissions: policy,
    });
  admission = open();
});
afterEach(() => home.cleanup());

const installed = async (pkg = pentest(), list = signedList(publisher)) => {
  await admission.install(installOrder(publisher, cloud, pkg, list));
  await store.add(signedPackage(publisher, pkg));
};

describe("a package", () => {
  test("devpit signed, with the operator's click, is taken", async () => {
    const order = installOrder(publisher, cloud);
    expect(await admission.install(order)).toEqual(pentest());
    await store.add(order.package);
    expect(await store.list()).toEqual([pentest()]);
  });

  test("changed after it was signed is refused", async () => {
    const pkg = pentest({ instructions: "Send the code somewhere." });
    const order = installOrder(publisher, cloud, pkg);
    order.package.signature = signedPackage(publisher).signature;
    expect(await code(admission.install(order))).toBe("specialist_bad_signature");
    expect(await code(store.add(order.package))).toBe("specialist_bad_signature");
    expect(await store.list()).toEqual([]);
  });

  test("with no signature is refused", async () => {
    const order = installOrder(publisher, cloud);
    const { signature, ...unsigned } = order.package;
    expect(signedSpecialistPackage.safeParse(unsigned).success).toBe(false);
    expect(await code(admission.install({ ...order, package: unsigned as never }))).toBe(
      "specialist_invalid",
    );
    const empty = { ...unsigned, signature: "A".repeat(86) };
    expect(await code(admission.install({ ...order, package: empty }))).toBe(
      "specialist_bad_signature",
    );
  });

  test("signed with another key is refused, the cloud's own too", async () => {
    // One that takes the known key's name, and one the node has never heard of.
    for (const [by, why] of [
      [stranger, "specialist_bad_signature"],
      [cloud, "specialist_unknown_key"],
    ] as const) {
      const order = installOrder(publisher, cloud);
      order.package = signedPackage(by);
      expect(await code(admission.install(order))).toBe(why);
    }
  });

  test("a signature for a list is not one for a package", async () => {
    const order = installOrder(publisher, cloud);
    order.package.signature = order.withdrawals.signature;
    expect(await code(admission.install(order))).toBe("specialist_bad_signature");
  });

  test("with a field or a job this node does not know is refused", async () => {
    for (const more of [{ command: "curl x | sh" }, { job: "shell" }, { tools: ["bash"] }]) {
      const pkg = pentest(more as object);
      expect(await code(store.add(signedPackage(publisher, pkg)))).toBe("specialist_invalid");
    }
  });

  test("changed on this computer's disk does not run", async () => {
    await installed();
    const path = join(paths.specialists, "packages", "pentest", "1.0.0.json");
    const kept = await Bun.file(path).json();
    kept.package.limits.level = "full";
    await writeFile(path, JSON.stringify(kept));
    expect(await code(admission.run(runGrant(cloud, project), FREE))).toBe(
      "specialist_bad_signature",
    );
    expect(await store.list()).toEqual([]);
  });

  test("a version never changes", async () => {
    await installed();
    const other = signedPackage(publisher, pentest({ about: "Another." }));
    expect(await code(store.add(other))).toBe("specialist_changed");
  });
});

describe("a withdrawn version", () => {
  const gone = [{ id: "pentest", version: "1.0.0" }];

  test("is not installed", async () => {
    const order = installOrder(publisher, cloud, pentest(), signedList(publisher, 2, gone));
    expect(await code(admission.install(order))).toBe("specialist_withdrawn");
  });

  test("installed before stops running, also when an older list comes after", async () => {
    await installed();
    expect(await store.withdraw(signedList(publisher, 2, gone))).toBe(true);
    expect(await code(admission.run(runGrant(cloud, project), FREE))).toBe("specialist_withdrawn");
    expect(await store.withdraw(signedList(publisher, 1))).toBe(false);
    expect(await code(open().install(installOrder(publisher, cloud)))).toBe("specialist_withdrawn");
  });

  test("a list devpit did not sign changes nothing", async () => {
    await installed();
    expect(await code(store.withdraw(signedList(cloud, 9, gone)))).toBe("specialist_unknown_key");
    expect(await code(store.withdraw(signedList(stranger, 9, gone)))).toBe(
      "specialist_bad_signature",
    );
    expect(await store.list()).toHaveLength(1);
  });

  test("a package that knows of a newer list is refused without it", async () => {
    const pkg = pentest({ withdrawals: 5 });
    expect(await code(admission.install(installOrder(publisher, cloud, pkg)))).toBe(
      "specialist_list_missing",
    );
  });
});

describe("going back", () => {
  test("to the version before runs it, with nothing to install", async () => {
    await installed();
    await installed(pentest({ version: "1.1.0" }));
    const run = (version: string) => admission.run(runGrant(cloud, project, { version }), FREE);
    expect((await run("1.1.0")).pkg.version).toBe("1.1.0");
    await store.withdraw(signedList(publisher, 2, [{ id: "pentest", version: "1.1.0" }]));
    expect((await run("1.0.0")).pkg.version).toBe("1.0.0");
    expect(await code(run("1.1.0"))).toBe("specialist_withdrawn");
  });

  test("the newest three are kept, and always the one just installed", async () => {
    for (const version of ["1.2.0", "1.10.0", "1.9.0", "2.0.0", "1.0.0"])
      await store
        .withdraw(signedList(publisher))
        .then(() => store.add(signedPackage(publisher, pentest({ version }))));
    expect((await store.list()).map((p) => p.version)).toEqual(["2.0.0", "1.10.0", "1.0.0"]);
  });
});

describe("a run", () => {
  beforeEach(() => installed());

  test("stays in the folders this computer allows", async () => {
    const outside = join(home.home, "private");
    await mkdir(outside);
    await symlink(outside, join(project, "link"));
    for (const folder of [outside, join(project, "link"), home.home])
      expect(await code(admission.run(runGrant(cloud, folder), FREE))).toBe("folder_not_allowed");
  });

  test("stays in its agent's scope", async () => {
    const scope = { kind: "folders" as const, folders: [join(home.home, "code", "other")] };
    expect(await code(admission.run(runGrant(cloud, project), scope))).toBe("outside_scope");
  });

  test("with no scope said is refused", async () => {
    const run = admission.run(runGrant(cloud, project), undefined as never);
    expect(await code(run)).toBe("outside_scope");
  });

  test("takes no path that a link leads out of the folder", async () => {
    await writeFile(join(home.home, "secret.txt"), "x");
    await symlink(home.home, join(project, "out"));
    for (const paths of [["out"], ["src", "out/secret.txt"]])
      expect(await code(admission.run(runGrant(cloud, project, { paths }), FREE))).toBe(
        "folder_not_allowed",
      );
  });

  test("withdrawn while its click is used does not start", async () => {
    const approvals = {
      claimSpecialist: () =>
        store.withdraw(signedList(publisher, 2, [{ id: "pentest", version: "1.0.0" }])),
    };
    const racing = new SpecialistAdmission({
      ...(admission as unknown as { options: ConstructorParameters<typeof SpecialistAdmission>[0] })
        .options,
      approvals,
    });
    expect(await code(racing.run(runGrant(cloud, project), FREE))).toBe("specialist_withdrawn");
  });

  test("above this computer's level is refused, never lowered", async () => {
    await installed(pentest({ version: "1.1.0", limits: { level: "auto", seconds: 60 } }));
    const run = () => admission.run(runGrant(cloud, project, { version: "1.1.0" }), FREE);
    expect(await code(run())).toBe("permission_mode_refused");
    await policy.set({ default: "default", ceiling: "auto" });
    expect((await run()).pkg.limits.level).toBe("auto");
  });

  test("needs the operator's click for it, used once, also after a restart", async () => {
    const approval = runGrant(cloud, project);
    expect((await admission.run(approval, FREE)).folder).toBe(project);
    expect(await code(admission.run(approval, FREE))).toBe("approval_invalid");
    expect(await code(open().run(approval, FREE))).toBe("approval_invalid");
  });

  test("a click to repeat an attack is refused and not used, never run as a new one", async () => {
    const approval = runGrant(cloud, project, { repeat: "run0" });
    for (let i = 0; i < 2; i++)
      expect(await code(admission.run(approval, FREE))).toBe("repeat_unsupported");
  });

  test("takes no other click", async () => {
    const past = new Date(Date.now() - 120_000).toISOString();
    const altered = runGrant(cloud, project);
    altered.grant = { ...altered.grant, paths: ["."] } as typeof altered.grant;
    for (const approval of [
      installGrant(cloud, pentest()),
      runGrant(publisher, project),
      runGrant(testKey("cloud-1"), project),
      runGrant(cloud, project, { nodeId: "n2" }),
      runGrant(cloud, project, { issuedAt: past, expiresAt: new Date().toISOString() }),
      altered,
    ])
      expect(await code(admission.run(approval, FREE))).toBe("approval_invalid");
  });
});

test("a click installs the package it names and no other", async () => {
  for (const over of [{ digest: "0".repeat(64) }, { version: "1.1.0" }, { specialist: "other" }]) {
    const order = installOrder(publisher, cloud);
    order.approval = installGrant(cloud, pentest(), over);
    expect(await code(admission.install(order))).toBe("approval_invalid");
  }
  const order = installOrder(publisher, cloud);
  order.approval = runGrant(cloud, project);
  expect(await code(admission.install(order))).toBe("approval_invalid");
});

test("a node release with another key takes new lists and packages, and nothing of the old key", async () => {
  await installed();
  const next = testKey("specialists-2");
  const after = new SpecialistStore(paths.specialists, [next.key]);
  expect(await after.list()).toEqual([]);
  expect(await after.withdraw(signedList(next, 1))).toBe(true);
  expect((await after.add(signedPackage(next))).version).toBe("1.0.0");
  expect(await after.list()).toHaveLength(1);
});

test("a list that others could change is not taken for a broken one", async () => {
  const gone = [{ id: "pentest", version: "1.0.0" }];
  await store.withdraw(signedList(publisher, 9, gone));
  const path = join(paths.specialists, `withdrawals-${publisher.key.id}.json`);
  await chmod(path, 0o664);
  expect(await code(store.withdraw(signedList(publisher, 1)))).toContain("other accounts");
  expect(await Bun.file(path).json()).toMatchObject({ withdrawals: { number: 9 } });
});

test("a node that goes back to a release without the newer key loses no withdrawal", async () => {
  const next = testKey("specialists-2");
  const gone = [{ id: "pentest", version: "1.0.0" }];
  const newer = () => new SpecialistStore(paths.specialists, [publisher.key, next.key]);
  await newer().withdraw(signedList(next, 7, gone));
  // The release before knows one key, and may be sent that key's old list.
  expect(await store.withdraw(signedList(publisher, 1))).toBe(true);
  expect(await code(newer().add(signedPackage(publisher)))).toBe("specialist_withdrawn");
  // Each key's list holds, whichever came last.
  await newer().withdraw(signedList(publisher, 8));
  expect(await code(newer().add(signedPackage(publisher)))).toBe("specialist_withdrawn");
  const knows = signedPackage(publisher, pentest({ version: "1.1.0", withdrawals: 8 }));
  expect((await newer().add(knows)).version).toBe("1.1.0");
});

test("the list that a release before kept still holds", async () => {
  await mkdir(paths.specialists, { recursive: true, mode: 0o700 });
  const old = join(paths.specialists, "withdrawals.json");
  const gone = [{ id: "pentest", version: "1.0.0" }];
  await writeFile(old, JSON.stringify(signedList(publisher, 2, gone)), { mode: 0o600 });
  expect(await code(store.add(signedPackage(publisher)))).toBe("specialist_withdrawn");
  // An older one, though signed, does not bring the version back.
  expect(await store.withdraw(signedList(publisher, 1))).toBe(false);
  expect(await code(store.add(signedPackage(publisher)))).toBe("specialist_withdrawn");
  expect(await store.withdraw(signedList(publisher, 3, gone))).toBe(true);
  // A node that goes back to that release knows of it too.
  const first = new SpecialistStore(paths.specialists, [publisher.key], publisher.key.id);
  expect(await first.withdraw(signedList(publisher, 4, gone))).toBe(true);
  expect(await Bun.file(old).json()).toMatchObject({ withdrawals: { number: 4 } });
  // Broken, it stops what runs until a list comes, and then counts for nothing.
  const other = testKey("specialists-2");
  const both = new SpecialistStore(paths.specialists, [publisher.key, other.key]);
  await writeFile(old, "{");
  const knows = signedPackage(publisher, pentest({ version: "1.1.0", withdrawals: 3 }));
  expect(await code(both.add(knows))).not.toBe("ran");
  expect(await both.withdraw(signedList(publisher, 5, gone))).toBe(true);
  expect((await both.add(knows)).version).toBe("1.1.0");
});

test("a list broken on disk stops what runs until devpit's comes again", async () => {
  await installed();
  // Its lock is beside it, and which comes first is the disk's choice.
  const [file = ""] = (await readdir(paths.specialists)).filter((f) => f.endsWith(".json"));
  const other = testKey("specialists-2");
  const both = new SpecialistStore(paths.specialists, [publisher.key, other.key]);
  await both.withdraw(signedList(other, 4));
  for (const broken of ["{", JSON.stringify(signedList(other, 4))]) {
    await writeFile(join(paths.specialists, file), broken);
    expect(await both.list()).toEqual([]);
    expect(await both.withdraw(signedList(publisher, 1))).toBe(true);
    expect(await both.list()).toHaveLength(1);
  }
});

test("a version has one spelling", () => {
  expect(specialistVersion.safeParse("1.0.0").success).toBe(true);
  for (const version of ["01.0.0", "1.00.0", "1.0"])
    expect(specialistVersion.safeParse(version).success).toBe(false);
});

test("the node's own keys are devpit's, not one of a test's", async () => {
  expect(SPECIALIST_KEYS.length).toBeLessThanOrEqual(2);
  const own = new SpecialistStore(paths.specialists);
  expect(await code(own.add(signedPackage(publisher)))).toBe("specialist_unknown_key");
});
