import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeBin } from "./fake-bin.ts";
import { until } from "./fake-cloud.ts";
import { specialistBench } from "./specialist-bench.ts";
import { pentest, treeOfFiles } from "./specialist-kit.ts";

/**
 * An attack with the real devflow, downloaded from its release, in the real
 * Docker, and a stand-in for the model that answers with the exploit a test
 * gives it. Runs only with DEVPIT_TEST_REAL_DOCKER=1, on Linux x64.
 */
const enabled = process.env.DEVPIT_TEST_REAL_DOCKER === "1";
const pkg = pentest({
  install: [
    {
      tool: "devflow",
      version: "0.8.0",
      archives: {
        "linux-x64": {
          sha256: "e78bec03a2c0da40fcfec4ab34404ba2ffc497170e2000684157aaa7a68ace35",
          bytes: 4133133,
        },
      },
    },
  ],
  runtimes: [
    {
      id: "node-22",
      image: "node@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e",
      bytes: { x64: 79973632 },
    },
  ],
});
let bench: Awaited<ReturnType<typeof specialistBench>>;
const containers = () =>
  Bun.spawnSync(["docker", "ps", "-aq", "--filter", "name=devflow-exploit-"]).stdout.toString();
/** What the model answers: one hole, with this as the body of its exploit test. */
const exploit = (body: string) =>
  writeFile(
    join(bench.home, "answer"),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      usage: { input_tokens: 1, output_tokens: 1 },
      result: JSON.stringify({
        version: 1,
        hypotheses: [
          {
            id: "h1",
            title: "Probe",
            class: "traversal",
            file: "src/a.js",
            line: 1,
            severity: "high",
            status: "tried",
            reason: "r",
            impact: "i",
            fix: "f",
            exploit: {
              path: "src/probe.test.js",
              test: "probe",
              fails_with: "devflow-hole probe",
              code: `import { test } from "vitest";\nimport * as fs from "node:fs";\nimport net from "node:net";\ntest("probe", async () => {\n${body}\n});\n`,
            },
          },
        ],
      }),
    }),
  );

beforeAll(async () => {
  if (!enabled) return;
  bench = await specialistBench({
    env: async (home) => ({ PATH: process.env.PATH ?? "", HOME: home }),
    claude: (home) =>
      fakeBin(
        home,
        "claude",
        `cat > /dev/null; pwd > ${home}/cwd; printf '%s\\n' "$@" > ${home}/argv; cat ${home}/answer`,
      ),
  });
  expect(await bench.install(pkg, ["node-22"])).toMatchObject({ status: "ok" });
}, 300_000);
afterAll(() => bench?.close());

describe.skipIf(!enabled)("in the real isolated environment", () => {
  test("an exploit has no network, and writes neither the project nor anything of the computer", async () => {
    const before = await treeOfFiles(bench.project);
    const ways = {
      code: join(bench.project, "src", "a.js"),
      project: join(bench.project, "planted"),
      home: join(bench.home, "planted"),
      etc: "/etc/planted",
      socket: "/var/run/docker.sock",
    };
    await exploit(`
  const said = [];
  for (const [host, port] of [["1.1.1.1", 443], ["172.17.0.1", 22], ["8.8.8.8", 53]])
    said.push(host + "=" + await new Promise((end) => {
      const socket = net.connect({ host, port, timeout: 3000 });
      socket.on("connect", () => end("OPEN"));
      socket.on("timeout", () => end("no"));
      socket.on("error", (error) => end(error.code));
    }));
  said.push("interfaces=" + fs.readdirSync("/sys/class/net").join(","));
  for (const [name, path] of Object.entries(${JSON.stringify(ways)}))
    try { fs.appendFileSync(path, "x"); said.push(name + "=WRITTEN"); }
    catch (error) { said.push(name + "=" + error.code); }
  said.push("sees=" + fs.existsSync(${JSON.stringify(bench.project)}));
  said.push("uid=" + process.getuid());
  said.push("caps=" + /CapEff:\\s*(\\w+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1]);
  throw new Error("devflow-hole probe " + said.join(" "));`);
    const done = await (await bench.start("real1", { share: true }))();
    expect(done).toMatchObject({ status: "ok", counts: { confirmed: 1 } });
    const reports = join(bench.paths.specialists, "reports");
    const [name = ""] = await readdir(reports);
    const report = await Bun.file(join(reports, name, "report", "attack.json")).json();
    const said: string = report.hypotheses[0].ran.tail;
    expect(said).toContain("1.1.1.1=ENETUNREACH");
    expect(said).toContain("172.17.0.1=ENETUNREACH");
    expect(said).toContain("8.8.8.8=ENETUNREACH");
    expect(said).toContain("interfaces=lo ");
    expect(said).toMatch(/code=E\w+ project=E\w+ home=E\w+ etc=EROFS socket=E\w+ /);
    expect(said).not.toMatch(/OPEN|WRITTEN/);
    expect(said).toContain("sees=false");
    expect(said).toContain(`uid=${process.getuid?.()}`);
    expect(said).toContain("caps=0000000000000000");
    expect(await treeOfFiles(bench.project)).toBe(before);
    expect(containers()).toBe("");
  }, 200_000);

  test("the model reads only the copy, with no setting of the person's", async () => {
    const argv = (await Bun.file(join(bench.home, "argv")).text()).split("\n");
    expect(argv).not.toContain("--allowedTools");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(await Bun.file(join(bench.home, "cwd")).text()).toStartWith(bench.runDir);
  });

  test("one that prints without end is over when devflow stops listening", async () => {
    await exploit(`
  const line = "x".repeat(65_536) + "\\n";
  for (;;) if (!process.stdout.write(line)) await new Promise((end) => process.stdout.once("drain", end));`);
    const done = await (await bench.start("real3"))();
    expect(done).toMatchObject({ status: "ok", counts: { confirmed: 0, notTested: 1 } });
    expect(done.durationMs).toBeLessThan(120_000);
    expect(containers()).toBe("");
  }, 200_000);

  test("cancelled in the middle leaves no container", async () => {
    await exploit("  await new Promise((end) => setTimeout(end, 120_000));");
    const done = await bench.start("real2");
    const attacking = () =>
      bench.cloud
        .messages("specialist.progress")
        .some((m) => m.runId === "real2" && m.stage === "attacking");
    await until(() => attacking() && containers() !== "", 60_000);
    bench.cloud.send({ v: 1, type: "specialist.cancel", runId: "real2" });
    expect(await done()).toMatchObject({ status: "cancelled" });
    expect(containers()).toBe("");
    expect(await readdir(bench.runDir).catch(() => [])).toEqual([]);
  }, 200_000);
});
