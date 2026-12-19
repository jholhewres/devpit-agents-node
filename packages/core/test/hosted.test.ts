import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { alive, HostedPanes, type Root, rootOf } from "@devpit/node-core";
import { eventually } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/** The terminals of a computer without tmux, which any system can hold: one process for each session. */
const main = fileURLToPath(new URL("../../../apps/daemon/src/main.ts", import.meta.url));
const command = [process.execPath, main, "session-host"];
const env = Object.fromEntries(
  Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
);

/** Echoes each line it is typed, says how wide it is, and starts a detached child when asked. */
const PROGRAM = `
process.stdin.setRawMode(true);
process.stdout.write("\\x1b[?2004hREADY\\r\\n");
let line = "";
process.stdin.on("data", (data) => {
  line += String(data).replace("\\x1b[200~", "<").replace("\\x1b[201~", ">");
  if (!line.endsWith("\\r")) return;
  const said = line.slice(0, -1);
  line = "";
  if (said === "exit") process.exit(3);
  if (said === "width") return void process.stdout.write("WIDTH " + process.stdout.columns + "\\r\\n");
  if (said === "long") return void process.stdout.write("\\x1b[31m" + "x".repeat(250) + "\\x1b[m\\r\\n");
  if (said === "rule") return void process.stdout.write("\u2500".repeat(process.stdout.columns) + "\\r\\n Do you want to proceed?\\r\\n");
  if (said === "child") {
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 600000)"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    child.unref();
    return void process.stdout.write("CHILD " + child.pid + ".\\r\\n");
  }
  process.stdout.write("GOT " + said.replaceAll("\\n", "|") + "\\r\\n");
});
`;

let home: Awaited<ReturnType<typeof tempHome>>;
let dir: string;
let panes: HostedPanes;
const open = (name: string) =>
  panes.launch({
    name,
    cwd: home.home,
    env,
    command: [process.execPath, "-e", PROGRAM],
    dir: home.home,
    exitFile: join(home.home, `${name}.ended`),
  });
const shows = (name: string, text: string) =>
  eventually(async () => (await panes.capture(name, 100)).join("\n").includes(text), 15_000);

beforeAll(async () => {
  home = await tempHome("dpn-hosted-");
  home.home = await realpath(home.home);
  dir = join(home.home, "panes");
  panes = new HostedPanes(dir, command);
});
afterAll(async () => {
  for (const name of await panes.list()) await panes.kill(name);
  await home.cleanup();
});

test("a session is typed in, read and resized, and outlives the node that opened it", async () => {
  await open("dp-a");
  await shows("dp-a", "READY");
  await panes.paste("dp-a", "olá\nmundo →");
  await panes.keys("dp-a", "Enter");
  // Bracketed, as its program asked, and whole.
  await shows("dp-a", "GOT <olá|mundo →>");
  await panes.bytes("dp-a", new TextEncoder().encode("long\r"));
  await eventually(
    async () => (await panes.capture("dp-a", 100)).join("").includes("x".repeat(250)),
    15_000,
  );
  expect((await panes.capture("dp-a", 5, true)).join("\n")).toContain("\u001b[38;5;1mx");
  const before = (await panes.panesOf("dp-a"))?.[0];

  panes = new HostedPanes(dir, command);
  expect(await panes.list()).toEqual(["dp-a"]);
  expect((await panes.panesOf("dp-a"))?.[0]).toMatchObject({ dead: false, pid: before?.pid });
  await panes.resize("dp-a", 80, 24);
  await panes.bytes("dp-a", new TextEncoder().encode("width\r"));
  await shows("dp-a", "WIDTH 80");
  expect((await panes.screen("dp-a")).length).toBe(24);
  // What stands under a row as wide as the screen is a row of its own.
  await panes.bytes("dp-a", new TextEncoder().encode("rule\r"));
  await shows("dp-a", "Do you want to proceed?");
  expect(await panes.screen("dp-a")).toContain(" Do you want to proceed?");
}, 60_000);

test("a stream gets the screen as it was and then what is written, each once", async () => {
  const file = join(home.home, "stream.out");
  const was = await panes.pipeToFile("dp-a", file, 50);
  expect(was.lines.join("\n")).toContain("WIDTH 80");
  expect(was.cursor).toMatchObject({ column: 0, hidden: false });
  await panes.bytes("dp-a", new TextEncoder().encode("after\r"));
  await eventually(async () => (await readFile(file, "utf8")).includes("GOT after"), 10_000);
  await panes.unpipe("dp-a");
  await panes.bytes("dp-a", new TextEncoder().encode("later\r"));
  await shows("dp-a", "GOT later");
  expect(await readFile(file, "utf8")).not.toContain("later");
}, 30_000);

test("abuse case: who does not know the session's secret reads and types nothing", async () => {
  const { socket } = JSON.parse(await readFile(join(dir, "dp-a.json"), "utf8"));
  for (const authorization of ["", "Bearer ", `Bearer ${"a".repeat(43)}`])
    for (const what of ["screen", "bytes", "end"]) {
      const answer = await fetch(`http://localhost/${what}`, {
        unix: join(dir, socket),
        method: "POST",
        headers: { authorization },
        body: JSON.stringify({ data: "eA==" }),
      });
      expect([answer.status, await answer.text()]).toEqual([401, ""]);
    }
  expect(await panes.list()).toEqual(["dp-a"]);
});

test("a program that ended keeps its last screen and its exit code until it is closed", async () => {
  await open("dp-b");
  await shows("dp-b", "READY");
  await panes.bytes("dp-b", new TextEncoder().encode("exit\r"));
  await eventually(async () => (await panes.panesOf("dp-b"))?.[0]?.dead === true, 10_000);
  expect((await panes.panes())?.get("dp-b")).toMatchObject({ dead: true, status: 3 });
  expect(await readFile(join(home.home, "dp-b.ended"), "utf8")).toBe("3");
  expect((await panes.capture("dp-b", 10)).join("\n")).toContain("READY");
  expect(await panes.kill("dp-b")).toBe(true);
  expect(await panes.panesOf("dp-b")).toEqual([]);
}, 30_000);

test("one that cannot start says why and leaves nothing running", async () => {
  const cannot = panes.launch({
    name: "dp-c",
    cwd: home.home,
    env,
    command: [join(home.home, "no-such-program.exe")],
    dir: home.home,
    exitFile: join(home.home, "c.ended"),
  });
  await cannot;
  await eventually(async () => (await panes.panesOf("dp-c"))?.[0]?.dead === true, 10_000);
  expect(await panes.kill("dp-c")).toBe(true);
}, 30_000);

test("closing a session takes its host, its files and, on Windows, whatever it detached", async () => {
  await panes.bytes("dp-a", new TextEncoder().encode("child\r"));
  await shows("dp-a", "CHILD ");
  const pid = Number(/CHILD (\d+)\./.exec((await panes.capture("dp-a", 20)).join("\n"))?.[1]);
  const own = (await panes.panesOf("dp-a"))?.[0]?.pid as number;
  const [program, child] = [own, pid].map((id) => rootOf(id) as Root);
  expect(await panes.kill("dp-a")).toBe(true);
  await eventually(async () => alive([program as Root]).length === 0, 5000);
  if (process.platform === "win32") expect(alive([child as Root])).toEqual([]);
  else process.kill(pid, "SIGKILL");
  expect(await panes.list()).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
}, 30_000);
