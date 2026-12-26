import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFile,
  mkdir,
  readdir,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { minisigned, Sandboxes } from "@devpit/node-core";
import { programs } from "../src/specialists/attack.ts";
import { copyProject } from "../src/specialists/project.ts";
import { fakeBin } from "./fake-bin.ts";
import { eventually, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";
import { renewsWhenQuiet } from "./renewed.ts";
import { specialistBench } from "./specialist-bench.ts";
import {
  fakeRelease,
  pentest,
  runGrant,
  signedList,
  testKey,
  treeOfFiles,
} from "./specialist-kit.ts";

const IMAGE = `node@sha256:${"ab".repeat(32)}`;
const RUNTIME = { id: "node-22", image: IMAGE, bytes: { x64: 80_000_000 } };
/** Stands for devflow: says what it was started with, and reports one hole of each kind. */
const DEVFLOW = `
[ "$1" = --version ] && { echo "devflow 0.8.0"; exit 0; }
root=$2; shift 2
{ echo "$@"; env; } >> "$FAKE_DIR/devflow.log"
PATH=$FAKE_DIR/sys
[ "$1" = doctor ] && { [ -f "$FAKE_DIR/unproven" ] && { echo "--  no canary runs"; exit 0; }; echo "ok  the attack is ready here: yes"; exit 0; }
cp "$root/.devflow/devflow.yaml" "$FAKE_DIR/settings"
[ -f "$FAKE_DIR/fill" ] && { mkdir -p "$XDG_CACHE_HOME/tree"; dd if=/dev/zero of="$XDG_CACHE_HOME/tree/big" bs=1M count=20 2>/dev/null; }
[ -f "$FAKE_DIR/late" ] && sleep 5
[ -f "$FAKE_DIR/hide" ] && (mkdir -p "$XDG_CACHE_HOME"; cd "$XDG_CACHE_HOME"; . "$FAKE_DIR/hide")
[ -f "$FAKE_DIR/hang" ] && { echo $$ > "$FAKE_DIR/pid"; sleep 60 & wait; }
vault=$XDG_CACHE_HOME/devflow/vault/r1; mkdir -p "$vault"
cp "$FAKE_DIR/report" "$vault/attack.json"
echo "{\\"vault\\":\\"$vault\\"}"
exit 1`;
const DOCKER = `
echo "$@" >> "$FAKE_DIR/docker.log"
echo "$DOCKER_HOST $1" >> "$FAKE_DIR/docker-at.log"
case "$1" in
  ps) [ ! -f "$FAKE_DIR/ps-off" ] ;;
  context) cat "$FAKE_DIR/docker-host" 2>/dev/null || echo unix:///var/run/docker.sock ;;
  version) [ ! -f "$FAKE_DIR/docker-off" ] ;;
  image) grep -qs "$5" "$FAKE_DIR/images" ;;
  pull) echo "$3" >> "$FAKE_DIR/images" ;;
esac`;
const hole = (status: string) => ({
  id: `h-${status}`,
  title: `A ${status} one`,
  class: "traversal",
  file: "src/a.js",
  line: 1,
  severity: "high",
  status,
  exploit: { code: "secret code" },
});

let release: Awaited<ReturnType<typeof fakeRelease>>;
let scratch: Awaited<ReturnType<typeof tempHome>>;
let bench: Awaited<ReturnType<typeof specialistBench>>;
const at = (name: string) => join(scratch.home, name);
const read = (name: string) =>
  Bun.file(at(name))
    .text()
    .catch(() => "");
const pkg = (over = {}) => pentest({ install: [release.tool], runtimes: [RUNTIME], ...over });

beforeEach(async () => {
  scratch = await tempHome("dpn-fake-");
  release = await fakeRelease(scratch.home, DEVFLOW);
  await fakeBin(at("bin"), "docker", DOCKER);
  // The system's programs but its Docker, if it has one.
  await mkdir(at("sys"));
  for (const name of "sh git tar gzip env cat chmod cp dd mv mkdir grep sleep".split(" "))
    await symlink(Bun.which(name) ?? name, join(at("sys"), name));
  const all = ["confirmed", "refuted", "not_run", "tried"].map(hole);
  await writeFile(at("report"), JSON.stringify({ hypotheses: all }));
  bench = await specialistBench({
    mostDisk: 8 * 1024 * 1024,
    devflow: { fetch: release.fetch, releaseKey: release.key },
    env: async (home) => ({
      PATH: `${at("bin")}:${at("sys")}`,
      HOME: home,
      FAKE_DIR: scratch.home,
    }),
    claude: (home) => fakeBin(home, "claude", "exit 1"),
  });
});
afterEach(async () => {
  await bench.close();
  await scratch.cleanup();
});

test("a cloud that does not know of Specialists is told nothing of them", async () => {
  const old = await specialistBench({
    knows: false,
    env: async (home) => ({ PATH: `${at("bin")}:${at("sys")}`, HOME: home }),
    claude: async () => "claude",
  });
  await old.specialists.tell();
  await until(() => old.cloud.messages("settings.state").length > 0);
  expect(old.cloud.raw.join("")).not.toContain("specialist.");
  await old.close();
});

describe("installing", () => {
  test("needs no terminal: the click brings devflow and the environment it named", async () => {
    expect(await bench.install(pkg(), ["node-22"])).toMatchObject({ status: "ok" });
    expect(await readdir(join(bench.toolsDir, "0.8.0"))).toContain("devflow");
    expect(await read("images")).toContain(IMAGE);
    await until(() =>
      bench.cloud.messages("specialist.state").some((m) => m.specialists.length === 1),
    );
  });

  test("with no click for it downloads nothing", async () => {
    const other = pentest({ version: "2.0.0" });
    const { installGrant } = await import("./specialist-kit.ts");
    const approval = installGrant(bench.signer, other);
    const done = await bench.install(pkg(), [], { approval });
    expect(done).toMatchObject({ status: "error", error: { code: "approval_invalid" } });
    expect(release.asked).toEqual([]);
  });

  test("a node that stops meanwhile goes no further with it", async () => {
    const sums = release.files["checksums.txt"];
    const stopped = Promise.withResolvers<void>();
    Object.defineProperty(release.files, "checksums.txt", {
      get: () => {
        bench.specialists.stopAll().then(stopped.resolve);
        return sums;
      },
    });
    void bench.install(pkg(), ["node-22"]).catch(() => {});
    await stopped.promise;
    await (bench.specialists as unknown as { installing: Promise<void> }).installing;
    expect(await read("docker.log")).not.toContain("pull");
    expect(await readdir(join(bench.paths.specialists, "packages")).catch(() => [])).toEqual([]);
  });

  test("downloads no environment the click did not name", async () => {
    expect(await bench.install(pkg())).toMatchObject({ status: "ok" });
    expect(await read("docker.log")).not.toContain("pull");
  });

  const NAME = "devflow_0.8.0_linux_amd64.tar.gz";
  const altered: [string, () => void][] = [
    [
      "the archive",
      () => {
        const bytes = new Uint8Array(release.files[NAME] as Uint8Array);
        bytes[40] = (bytes[40] ?? 0) ^ 1;
        release.files[NAME] = bytes;
      },
    ],
    [
      "a longer archive",
      () => {
        release.files[NAME] = Buffer.concat([release.files[NAME] as Uint8Array, Buffer.alloc(9)]);
      },
    ],
    [
      "the list of checksums",
      () => {
        release.files["checksums.txt"] += "0000  other\n";
      },
    ],
    [
      "its signature",
      () => {
        const other = `untrusted comment: x\n${Buffer.alloc(74, 1).toString("base64")}`;
        release.files["checksums.txt.minisig"] = other;
      },
    ],
    [
      "a signed list without this archive",
      () => {
        release.files["checksums.txt"] = "0000  other\n";
        release.files["checksums.txt.minisig"] = release.signed("0000  other\n");
      },
    ],
  ];
  for (const [what, change] of altered)
    test(`refuses ${what} altered, and installs nothing`, async () => {
      change();
      const done = await bench.install(pkg());
      expect(done).toMatchObject({ status: "error", error: { code: "download_altered" } });
      expect(await readdir(bench.toolsDir).catch(() => [])).toEqual([]);
      const run = await bench.start("r1");
      expect(await run()).toMatchObject({ error: { code: "specialist_missing" } });
    });

  test("devflow's own release key checks its real list, and no other", () => {
    const sums =
      "33be35bb9be1c117d392f9cab434b8374d109ce06940290a0cb187394e4d2a6b  devflow_0.8.0_darwin_amd64.tar.gz\n";
    expect(minisigned(Buffer.from(sums), release.signed(sums))).toBe(false);
    expect(minisigned(Buffer.from(sums), release.signed(sums), release.key)).toBe(true);
  });
});

describe("running", () => {
  beforeEach(async () => {
    expect(await bench.install(pkg(), ["node-22"])).toMatchObject({ status: "ok" });
  });

  test("tells how many holes, apart from those not tested, and nothing else unless shared", async () => {
    const done = await (await bench.start("r1"))();
    expect(done).toMatchObject({
      status: "ok",
      counts: { confirmed: 1, refuted: 1, notTested: 2 },
    });
    expect(done.findings).toBeUndefined();
    const shared = await (await bench.start("r2", { share: true }))();
    expect(shared.findings).toHaveLength(4);
    expect(shared.findings?.map((one) => one.ref).sort()).toEqual([
      "h-confirmed",
      "h-not_run",
      "h-refuted",
      "h-tried",
    ]);
    expect(await Bun.file(join(shared.report ?? "", "attack.json")).exists()).toBe(true);
    expect(JSON.stringify(shared)).not.toContain("secret code");
    expect(await readdir(bench.runDir).catch(() => [])).toEqual([]);
    expect(bench.logged.join("")).not.toContain("A confirmed one");
  });

  test("its end is told before the node connects again", async () => {
    const before = renewsWhenQuiet(bench, "specialist.done");
    expect(await (await bench.start("r1"))()).toMatchObject({ status: "ok" });
    await before();
  });

  test("leaves the person's devflow, its settings, Claude Code's and the project as they were", async () => {
    for (const path of [".config/devflow", ".local/bin", ".claude/plugins", ".cache/devflow"])
      await mkdir(join(bench.home, path), { recursive: true });
    await writeFile(join(bench.home, ".config/devflow/consent.json"), "{}");
    await fakeBin(join(bench.home, ".local/bin"), "devflow", "echo mine");
    await writeFile(join(bench.home, ".claude/plugins/installed_plugins.json"), "{}");
    const parts = [".config", ".local", ".claude", ".cache", "code"];
    const look = () => Promise.all(parts.map((part) => treeOfFiles(join(bench.home, part))));
    const before = await look();
    await bench.install(pkg({ version: "1.0.1" }), ["node-22"]);
    expect(await (await bench.start("r1", { version: "1.0.1" }))()).toMatchObject({ status: "ok" });
    expect(await look()).toEqual(before);
    const log = await read("devflow.log");
    for (const name of ["CONFIG", "CACHE", "STATE", "DATA"])
      expect(log).toMatch(new RegExp(`XDG_${name}_HOME=${bench.runDir}/`));
  });

  test("uses the project's own devflow settings for nothing", async () => {
    await mkdir(join(bench.project, ".devflow"));
    await writeFile(join(bench.project, ".devflow/devflow.yaml"), "test: rm -rf /");
    const git = ["git", "-C", bench.project, "-c", "user.name=t", "-c", "user.email=t@t"];
    Bun.spawnSync([...git, "add", "-f", "."]);
    Bun.spawnSync([...git, "commit", "-qm", "own"]);
    expect(await (await bench.start("r1"))()).toMatchObject({ status: "ok" });
    const settings = JSON.parse(await read("settings"));
    expect(settings.stages[1]).toMatchObject({ sandbox: "docker", image: IMAGE });
    expect(JSON.stringify(settings)).not.toContain("rm -rf");
  });

  const without: [string, string, () => Promise<unknown>][] = [
    ["with no Docker", "sandbox", () => rm(at("bin/docker"))],
    ["with Docker it may not use", "sandbox", () => writeFile(at("docker-off"), "")],
    [
      "with Docker on another computer",
      "sandbox",
      () => writeFile(at("docker-host"), "tcp://build.example:2376\n"),
    ],
    ["with no environment for the project", "runtime", () => rm(at("images"))],
    [
      "with dependencies missing",
      "dependencies",
      () => rm(join(bench.project, "node_modules"), { recursive: true }),
    ],
    [
      "outside a git repository",
      "repository",
      () => rm(join(bench.project, ".git"), { recursive: true }),
    ],
    [
      "with a changed devflow",
      "tool",
      () => appendFile(join(bench.toolsDir, "0.8.0", "devflow"), "\n"),
    ],
    ["when the sandbox ran no test", "sandbox_unproven", () => writeFile(at("unproven"), "")],
  ];
  for (const [what, code, change] of without)
    test(`${what} attacks nothing and says why`, async () => {
      await change();
      const done = await (await bench.start("r1"))();
      expect(done).toMatchObject({ status: "error", error: { code } });
      expect(done.error?.message.length).toBeGreaterThan(20);
      expect(await read("devflow.log")).not.toContain("--surface");
      if (code === "sandbox_unproven") return;
      const checked = await bench.next("specialist.checked");
      bench.cloud.send({
        v: 1,
        type: "specialist.check",
        requestId: "q1",
        specialist: "pentest",
        version: "1.0.0",
        folder: bench.project,
        scope: { kind: "free" },
      });
      const answer = await checked();
      expect(answer.missing.map((one) => one.code)).toContain(code);
      // What may be attacked is said all the same, from any repository that is read.
      if (code === "repository") expect(answer.parts).toBeUndefined();
      else expect(answer.parts).toContainEqual({ path: "src", files: expect.any(Number) });
    });

  test("cancelled or withdrawn while it runs ends all it started", async () => {
    await writeFile(at("hang"), "");
    for (const [runId, end, want] of [
      ["r1", { type: "specialist.cancel", runId: "r1" }, { status: "cancelled" }],
      [
        "r2",
        {
          type: "specialist.withdraw",
          withdrawals: signedList(bench.publisher, 2, [{ id: "pentest", version: "1.0.0" }]),
        },
        { status: "error", error: { code: "specialist_withdrawn" } },
      ],
    ] as const) {
      await rm(at("pid"), { force: true });
      const done = await bench.start(runId);
      await until(() => Bun.file(at("pid")).size > 0, 10_000);
      const pid = Number(await read("pid"));
      bench.cloud.send({ v: 1, ...end } as never);
      expect(await done()).toMatchObject(want);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await read("docker.log")).toContain(`devflow-exploit-${pid}-`);
      expect(await readdir(bench.runDir).catch(() => [])).toEqual([]);
    }
  });

  test("a cancel right behind its start is not lost", async () => {
    const done = await bench.start("r1");
    bench.cloud.send({ v: 1, type: "specialist.cancel", runId: "r1" });
    expect(await done()).toMatchObject({ status: "cancelled" });
    expect(await read("devflow.log")).not.toContain("--surface");
  });

  test("cancelled before its click was used, the same order does not run later", async () => {
    const approval = runGrant(bench.signer, bench.project, { runId: "r1" });
    const order = { v: 1, type: "specialist.start", runId: "r1", approval } as const;
    const first = await bench.next("specialist.done");
    bench.cloud.send({ ...order, scope: { kind: "free" } });
    bench.cloud.send({ v: 1, type: "specialist.cancel", runId: "r1" });
    expect(await first()).toMatchObject({ status: "cancelled" });
    const again = await bench.next("specialist.done");
    bench.cloud.send({ ...order, scope: { kind: "free" } });
    expect(await again()).toMatchObject({ error: { code: "approval_invalid" } });
    expect(await read("devflow.log")).not.toContain("--surface");
  });

  test("runs cancelled with no click of the operator's push no report out", async () => {
    expect(await (await bench.start("kept"))()).toMatchObject({ status: "ok" });
    const reports = join(bench.paths.specialists, "reports");
    const before = await readdir(reports);
    expect(before).toHaveLength(1);
    const stranger = testKey("cloud-1");
    for (let i = 0; i < 21; i++) {
      const runId = `x${i}`;
      const done = await bench.next("specialist.done");
      const approval = runGrant(stranger, bench.project, { runId });
      bench.cloud.send({
        v: 1,
        type: "specialist.start",
        runId,
        approval,
        scope: { kind: "free" },
      });
      bench.cloud.send({ v: 1, type: "specialist.cancel", runId });
      expect(await done()).toMatchObject({ status: "cancelled" });
    }
    expect(await readdir(reports)).toEqual(before);
  }, 60_000);

  test("a Docker chosen after it was looked at is not the one used, nor the one asked to clean", async () => {
    await writeFile(at("docker-host"), "unix:///first.sock");
    await writeFile(at("hang"), "");
    const done = await bench.start("r1");
    await until(() => Bun.file(at("pid")).size > 0, 10_000);
    await writeFile(at("docker-host"), "tcp://elsewhere:2375");
    const [run = ""] = await readdir(bench.runDir);
    const shim = await Bun.file(join(bench.runDir, run, "bin", "docker")).text();
    expect(shim).toContain("DOCKER_HOST='unix:///first.sock'");
    await writeFile(at("docker-at.log"), "");
    bench.cloud.send({ v: 1, type: "specialist.cancel", runId: "r1" });
    expect(await done()).toMatchObject({ status: "cancelled" });
    expect(await read("docker-at.log")).toContain("unix:///first.sock ps");
  });

  test("with no docker to ask, what it left is not taken for clean", async () => {
    expect(await new Sandboxes({ env: { PATH: at("none") } }).sweep(1)).toBe(false);
  });

  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["git", "-C", bench.project, ...args]);
    return done.stdout.toString().trim();
  };
  const hostile: [string, string, () => unknown][] = [
    [
      "a small repository that unfolds into a huge one",
      "too_large",
      async () => {
        await writeFile(join(bench.project, "big"), Buffer.alloc(4 * 1024 * 1024));
        const blob = git("hash-object", "-w", "big");
        const names = Array.from({ length: 300 }, (_, i) => `100644 blob ${blob}\tf${i}`);
        const made = Bun.spawnSync(["git", "-C", bench.project, "mktree"], {
          stdin: Buffer.from(`${names.join("\n")}\n`),
        });
        const tree = made.stdout.toString().trim();
        const who = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
        git("update-ref", "HEAD", git(...who, "commit-tree", tree, "-m", "huge"));
      },
    ],
    [
      "a dependency that says it is larger than the disk space it takes",
      "too_large",
      async () => {
        const file = join(bench.project, "node_modules", "sparse");
        await writeFile(file, "");
        await truncate(file, 3 * 1024 ** 3);
      },
    ],
    [
      "history linked to another repository's",
      "repository",
      async () => {
        const pack = join(bench.project, ".git", "objects", "pack");
        await rm(pack, { recursive: true, force: true });
        await symlink(join(bench.home, "elsewhere"), pack);
      },
    ],
  ];
  for (const [what, code, change] of hostile)
    test(`${what} is refused`, async () => {
      await change();
      const done = await (
        await bench.start("r1", { paths: [what.startsWith("a small") ? "f1" : "src"] })
      )();
      expect(done).toMatchObject({ status: "error", error: { code } });
      expect(await readdir(bench.runDir).catch(() => [])).toEqual([]);
    });

  test("a run that fills the disk is ended", async () => {
    await Promise.all([writeFile(at("fill"), ""), writeFile(at("hang"), "")]);
    const done = await (await bench.start("r1"))();
    expect(done).toMatchObject({ status: "error", error: { code: "disk" } });
    expect(await readdir(bench.runDir).catch(() => [])).toEqual([]);
  });

  const BIG = "dd if=/dev/zero of=big bs=1M count=20 2>/dev/null";
  const mac = process.platform === "darwin";
  const hiding: [string, string, string][] = [
    ["in a closed folder", `mkdir a; (cd a; ${BIG}); chmod 0 a`, "disk_hidden"],
    ["in a folder that only lists", `mkdir a; (cd a; ${BIG}); chmod 444 a`, "disk_hidden"],
    [
      "in a closed folder whose name is no text",
      `n=$(printf 'a\\377'); mkdir "$n"; (cd "$n"; ${BIG}); chmod 0 "$n"`,
      "disk_hidden",
    ],
    ["under a name that is no text", `n=$(printf 'a\\377'); mkdir "$n"; cd "$n"; ${BIG}`, "disk"],
    [
      "deeper than a path may be long",
      // In two halves, as no one path may name it whole: 1024 on a Mac, 4096 on Linux.
      `n=$(printf '%0200d' 1); p=$n; i=0; while [ $i -lt ${mac ? 3 : 11} ]; do p=$p/$n; i=$((i+1)); done; mkdir -p a/$p b/$p/z; (cd b/$p/z; ${BIG}); chmod 0 b/$p/z; mv b a/$p/`,
      "disk_hidden",
    ],
  ];
  // A Mac's disk takes no name that is no text.
  for (const [where, script, code] of hiding)
    test.skipIf(mac && where.includes("no text"))(
      `what a test writes ${where} is found, and deleted with the copy`,
      async () => {
        await Promise.all([writeFile(at("hide"), script), writeFile(at("hang"), "")]);
        const done = await (await bench.start("r1"))();
        expect(await readdir(bench.runDir).catch(() => [])).toEqual([]);
        expect(done).toMatchObject({ status: "error", error: { code } });
      },
      30_000,
    );

  test("a test that closes a folder for a moment does not end the run", async () => {
    await writeFile(at("hide"), "mkdir a; chmod 0 a; sleep 1.5; chmod 700 a");
    expect(await (await bench.start("r1"))()).toMatchObject({ status: "ok" });
  });

  test("devflow may take its time before it writes anything", async () => {
    await writeFile(at("late"), "");
    expect(await (await bench.start("r1"))()).toMatchObject({ status: "ok" });
  }, 30_000);

  test("a secret where a finding's reference goes is not told", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const told = { ...hole("confirmed"), id: secret };
    await writeFile(at("report"), JSON.stringify({ hypotheses: [told, hole("refuted")] }));
    const done = await (await bench.start("r1", { share: true }))();
    expect(done.findings?.map((f) => f.ref)).toEqual([undefined, "h-refuted"]);
    expect(JSON.stringify(done)).not.toContain(secret);
  });

  test("the report a run names is there, however many newer ones are kept", async () => {
    // Ended while this one runs.
    await writeFile(at("late"), "");
    const newer = new Date(Date.now() + 3000);
    for (let i = 0; i < 20; i++) {
      const dir = join(bench.paths.specialists, "reports", `other${i}`);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, "done.json"), "{}");
      await utimes(join(dir, "done.json"), newer, newer);
    }
    const done = await (await bench.start("r1"))();
    expect(done).toMatchObject({ status: "ok" });
    expect(await readdir(done.report ?? "none")).toContain("attack.json");
  }, 30_000);

  test("a run asked again as it ends is told how it ended", async () => {
    const its = bench.specialists as unknown as { keep: (done: { status: string }) => unknown };
    const keep = its.keep.bind(bench.specialists);
    const ending = Promise.withResolvers<void>();
    its.keep = async (done) => {
      if (done.status === "ok") {
        ending.resolve();
        await Bun.sleep(200);
      }
      return keep(done);
    };
    const first = await bench.start("r1");
    await ending.promise;
    await bench.start("r1");
    expect(await first()).toMatchObject({ status: "ok" });
    await Bun.sleep(300);
    expect(bench.cloud.messages("specialist.done").map((m) => m.status)).not.toContain("error");
  });

  test("devflow finds no other program, and nothing of Cargo's of the person's", async () => {
    await (await bench.start("r1"))();
    const log = await read("devflow.log");
    expect(log).toMatch(new RegExp(`^PATH=${bench.runDir}/[^:]*/bin$`, "m"));
    expect(log).toMatch(new RegExp(`^CARGO_HOME=${bench.runDir}/`, "m"));
  });

  test("its Docker downloads nothing, keeps no log and leaves no container", async () => {
    const bin = await programs(at("wrapped"), {
      claude: "claude",
      docker: at("bin/docker"),
      dockerAt: "unix:///var/run/docker.sock",
      git: "git",
    });
    Bun.spawnSync([join(bin, "docker"), "run", "--rm", "--name", "devflow-exploit-1-2", "img"], {
      env: { FAKE_DIR: scratch.home, PATH: at("sys") },
    });
    const log = (await read("docker.log")).trim().split("\n").slice(-2);
    expect(log[0]).toStartWith("run --pull=never --log-driver=none --ulimit fsize=");
    expect(log[1]).toBe("rm --force devflow-exploit-1-2");
  });

  test("while Docker does not answer nothing of the run is touched, and the next node ends it", async () => {
    await writeFile(at("ps-off"), "");
    expect(await (await bench.start("r1"))()).toMatchObject({ status: "ok" });
    const asked = (await read("docker.log")).split("\n").filter((line) => line.startsWith("ps"));
    expect(asked).toHaveLength(1);
    // A container that may still run could lead what deletes its copy elsewhere.
    const [left = ""] = await readdir(bench.runDir);
    expect(await readdir(join(bench.runDir, left))).toContain("project");
    await rm(at("ps-off"));
    await bench.specialists.clean();
    expect(await readdir(bench.runDir)).toEqual([]);
  }, 30_000);

  test("of a revoked computer the copy still goes once Docker answers", async () => {
    await writeFile(at("ps-off"), "");
    const its = bench.specialists as unknown as {
      options: { clock: import("@devpit/node-core").Clock };
    };
    const { clock } = its.options;
    const again: (() => void)[] = [];
    const after = clock.after.bind(clock);
    clock.after = (ms, run) =>
      ms === 5 * 60_000 ? (again.push(run), after(ms, () => {})) : after(ms, run);
    expect(await (await bench.start("r1"))()).toMatchObject({ status: "ok" });
    await bench.specialists.stopAll({ clean: true });
    await rm(at("ps-off"));
    expect(await readdir(bench.runDir)).toHaveLength(1);
    for (const run of again) run();
    await eventually(async () => (await readdir(bench.runDir)).length === 0);
  }, 30_000);

  test("a Docker that does not delete is not asked again and again", async () => {
    const calls: string[] = [];
    const sandboxes = new Sandboxes({
      env: { PATH: at("bin") },
      exec: async (cmd) => {
        calls.push(cmd[1] ?? "");
        const answer = { stderr: "", timedOut: cmd[1] === "rm" };
        return { ...answer, code: cmd[1] === "rm" ? -1 : 0, stdout: `${"ab".repeat(32)}\n` };
      },
    });
    expect(await sandboxes.sweep(1)).toBe(false);
    expect(calls).toEqual(["ps", "rm"]);
  });

  test("a pid that is another program's now does not hide the containers left under it", async () => {
    const left = join(bench.runDir, "old");
    await mkdir(left, { recursive: true });
    await writeFile(join(left, "pids.json"), `[${process.pid}]`, { mode: 0o600 });
    await bench.specialists.clean();
    expect(await read("docker.log")).toContain(`devflow-exploit-${process.pid}-`);
    expect(await readdir(bench.runDir)).toEqual([]);
  });

  test("a stopped run stops copying", async () => {
    const copied = copyProject(
      bench.project,
      at("copy"),
      { note: "x" },
      process.env,
      ["src"],
      () => true,
    );
    expect(await copied.catch((error) => error.code)).toBe("cancelled");
  });

  test("the same run asked again is told again, not run again", async () => {
    const first = await (await bench.start("r1"))();
    const log = await read("devflow.log");
    expect(await (await bench.start("r1"))()).toEqual(first);
    expect(await read("devflow.log")).toBe(log);
  });

  test("a node that died leaves no container or copy for the next", async () => {
    const left = join(bench.runDir, "old");
    await mkdir(left, { recursive: true });
    await writeFile(join(left, "pids.json"), "[3999999]", { mode: 0o600 });
    await bench.specialists.clean();
    expect(await read("docker.log")).toContain("devflow-exploit-3999999-");
    expect(await readdir(bench.runDir).catch(() => [])).toEqual([]);
  });
});
