import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  type DevpitNode,
  type Logger,
  type Sessions,
  silentLogger,
  Terminals,
  Tmux,
  tmuxSocketFor,
} from "@devpit/node-core";
import { terminalOpen } from "@devpit/protocol";
import xterm from "@xterm/headless";
import { eventually } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

type Message = { type: string; streamId: string } & Record<string, unknown>;

let home: Awaited<ReturnType<typeof tempHome>>;
let tmux: Tmux;
let terminals: Terminals;
let allowed: boolean;
const handlers = new Map<string, (message: Message) => unknown>();
let sent: Message[];
let logs: { message: string; fields: Record<string, unknown> }[];

const deliver = (message: Message) => handlers.get(message.type)?.(message);
/** What a stream sent, as text. */
const output = (from = 0) =>
  sent
    .filter((m) => m.type === "terminal.output")
    .slice(from)
    .map((m) => Buffer.from(String(m.data), "base64").toString())
    .join("");
const count = () => sent.filter((m) => m.type === "terminal.output").length;

beforeEach(async () => {
  home = await tempHome("dpn-terminal-");
  tmux = new Tmux(tmuxSocketFor(home.home), join(home.home, "tmux.conf"));
  sent = [];
  logs = [];
  allowed = true;
  const say = (message: string, fields: Record<string, unknown> = {}) => {
    logs.push({ message, fields });
  };
  const node = {
    on: (type: string, handler: (message: Message) => unknown) => handlers.set(type, handler),
    send: (message: Message) => sent.push(message),
    announce: () => {},
    noteTerminalInput: () => {},
    sendError: () => {},
  } as unknown as DevpitNode;
  terminals = new Terminals({
    node,
    tmux,
    sessions: {
      tmuxName: () => "dp-t1",
      onEnded: () => () => {},
      promptMoves: () => false,
      typed: () => {},
    } as unknown as Sessions,
    dir: join(home.home, "run"),
    pollMs: 50,
    logger: { ...silentLogger, info: say, warn: say } as Logger,
    input: { allowed: async () => allowed },
  });
  await mkdir(join(home.home, "run"), { recursive: true });
});

afterEach(async () => {
  await terminals.closeAll();
  await tmux.kill("dp-t1");
  await home.cleanup();
});

const run = (script: string) =>
  tmux.newSession({ name: "dp-t1", cwd: home.home, env: {}, command: ["/bin/sh", "-c", script] });
const shows = (text: string) =>
  eventually(async () => (await tmux.screen("dp-t1")).join("\n").includes(text), 10_000);
const open = (more: object = {}) =>
  deliver({ type: "terminal.open", streamId: "st1", sessionId: "s1", ...more });
const close = () => deliver({ type: "terminal.close", streamId: "st1" });

test("a pane answers the size it has once it is given one", async () => {
  await run("sleep 60");
  expect(await tmux.resize("dp-t1", 47, 30)).toEqual({ cols: 47, rows: 30 });
  expect(await tmux.resize("dp-none", 47, 30)).toBeUndefined();
});

test("a stream opens with the modes its program set, so pastes and arrows go as it asked", async () => {
  await run("printf '\\033[?1h\\033[?1002h\\033[?1006h\\033[?2004hready'; sleep 60");
  await shows("ready");
  await open({ cols: 80, rows: 24 });
  const first = output();
  for (const mode of [1, 1002, 1006, 2004]) expect(first).toContain(`\x1b[?${mode}h`);
  expect(first).not.toContain("\x1b[?1049h");
  expect(first.indexOf("\x1b[?1h")).toBeLessThan(first.indexOf("ready"));
});

test("an open may ask for more of the past than the usual 200 lines", async () => {
  await run('i=0; while [ $i -lt 900 ]; do i=$((i+1)); echo "line $i."; done; sleep 60');
  await shows("line 900.");
  await open({ cols: 80, rows: 24 });
  expect(output()).toContain("line 800.");
  expect(output()).not.toContain("line 300.");
  await close();
  sent = [];
  await open({ cols: 80, rows: 24, history: 1000 });
  expect(output()).toContain("line 1.");
  const asks = (history: number) =>
    terminalOpen.safeParse({ v: 1, type: "terminal.open", streamId: "a", sessionId: "b", history })
      .success;
  expect([asks(5000), asks(5001), asks(-1)]).toEqual([true, false, false]);
});

test("a burst of sizes gives the pane the last one, draws its screen again, and loses nothing after", async () => {
  await run('echo first; while read l; do echo "GOT<<$l>>"; done');
  await shows("first");
  await open({ cols: 120, rows: 30 });
  const resize = tmux.resize.bind(tmux);
  const given: number[] = [];
  tmux.resize = (name, cols, rows) => {
    given.push(cols);
    return resize(name, cols, rows);
  };
  const before = count();
  for (let cols = 119; cols >= 60; cols--)
    deliver({ type: "terminal.resize", streamId: "st1", cols, rows: 20 });
  await eventually(async () => output(before).includes("first"), 5000);
  expect(given.at(-1)).toBe(60);
  expect(given.length).toBeLessThan(5);
  await tmux.keys("dp-t1", "after", "Enter");
  await eventually(async () => output(before).includes("GOT<<after>>"), 5000);
  expect(output(before).split("GOT<<after>>")).toHaveLength(2);
  const seqs = sent.filter((m) => m.type === "terminal.output").map((m) => m.seq);
  expect(seqs).toEqual(seqs.map((_, i) => i));
});

test("a new size in the middle of an answer leaves no line twice, and keeps the past that was sent", async () => {
  // As an Ink app: each line goes in above a prompt box as wide as the pane, drawn again under it.
  const app = join(home.home, "app.sh");
  await Bun.write(
    app,
    `rule() { printf '%*s' "$(stty size | cut -d' ' -f2)" '' | tr ' ' '-'; }
printf '%s\\r\\n> ' "$(rule)"
i=0; while [ $i -lt 400 ]; do i=$((i+1))
printf '\\r\\033[2K\\033[1A\\033[2Kline %03d of the answer\\r\\n%s\\r\\n> ' $i "$(rule)"
done; sleep 60`,
  );
  await run(`sh ${app}`);
  await shows("line 100 ");
  const page = new xterm.Terminal({ cols: 90, rows: 20, scrollback: 5000, allowProposedApi: true });
  let drawn = 0;
  const draw = async () => {
    const chunks = sent.filter((m) => m.type === "terminal.output").slice(drawn);
    drawn += chunks.length;
    for (const { data } of chunks) page.write(Buffer.from(String(data), "base64"));
    await new Promise<void>((done) => page.write("", done));
  };
  await open({ cols: 90, rows: 20 });
  for (const cols of [60, 42, 70, 50]) {
    for (let n = 0; n < 12; n++) {
      await Bun.sleep(10);
      await draw();
    }
    // The page takes its size at once, and what comes before the pane does is laid out for another.
    page.resize(cols, 20);
    deliver({ type: "terminal.resize", streamId: "st1", cols, rows: 20 });
  }
  await eventually(async () => output().includes("line 400 "), 10_000);
  await Bun.sleep(300);
  await draw();
  const { active } = page.buffer;
  const shown = Array.from({ length: active.length }, (_, y) =>
    active.getLine(y)?.translateToString(true),
  );
  const lines = shown.flatMap((line) => /^line (\d{3}) /.exec(line ?? "")?.[1] ?? []);
  // Each once, in order and with none missing, from the first kept to the last.
  const first = Number(lines[0]);
  expect(lines.map(Number)).toEqual(Array.from({ length: lines.length }, (_, i) => first + i));
  expect(lines.at(-1)).toBe("400");
  expect(lines.length).toBeGreaterThan(280);
  page.dispose();
}, 20_000);

/** What a web terminal of this size shows of all that was sent, its past too. */
async function pageOf(cols: number, rows: number) {
  const page = new xterm.Terminal({ cols, rows, scrollback: 10_000, allowProposedApi: true });
  let at = 0;
  const read = async () => {
    const chunks = sent.filter((m) => m.type === "terminal.output").slice(at);
    at += chunks.length;
    for (const { data } of chunks) page.write(Buffer.from(String(data), "base64"));
    await new Promise<void>((done) => page.write("", done));
    const { active } = page.buffer;
    return Array.from({ length: active.length }, (_, y) => active.getLine(y))
      .filter((line) => !line?.isWrapped)
      .flatMap((line) => /^row (\d+) /.exec(line?.translateToString(true) ?? "")?.[1] ?? []);
  };
  return { page, read };
}

test("a new height leaves the past the web has, and sends none of it again", async () => {
  await run('i=0; while [ $i -lt 3000 ]; do i=$((i+1)); echo "row $i of it"; done; sleep 60');
  await shows("row 3000 ");
  const { page, read } = await pageOf(80, 24);
  await open({ cols: 80, rows: 24, history: 2500 });
  await eventually(async () => output().includes("row 3000 "));
  const before = await read();
  expect(before.length).toBeGreaterThan(2400);
  const bytes = output().length;
  for (const rows of [12, 30]) {
    page.resize(80, rows);
    const from = output().length;
    deliver({ type: "terminal.resize", streamId: "st1", cols: 80, rows });
    await eventually(async () => output().length > from);
    await Bun.sleep(100);
    expect(await read()).toEqual(before);
  }
  expect(output().length - bytes).toBeLessThan(4000);
  page.dispose();
});

test("a long paste is typed whole, in its order", async () => {
  allowed = true;
  const text = Array.from({ length: 700 }, (_, i) => `linha ${i} é ✅`).join("\n");
  const size = Buffer.byteLength(text);
  const into = join(home.home, "typed");
  await run(`stty raw -echo; echo ready; head -c ${size} > '${into}'; echo done; sleep 60`);
  await shows("ready");
  await open();
  await eventually(async () => output().includes("ready"));
  deliver({ type: "terminal.input", streamId: "st1", data: Buffer.from(text).toString("base64") });
  await shows("done");
  expect(await Bun.file(into).text()).toBe(text);
});

test("a taller pane shows no line twice, with a status line under the cursor", async () => {
  await run(
    'sleep 1; i=0; while [ $i -lt 200 ]; do i=$((i+1)); echo "row $i of it"; done; printf "\\nstatus\\033[2A"; sleep 60',
  );
  const { page, read } = await pageOf(80, 24);
  await open({ cols: 80, rows: 24, history: 500 });
  await eventually(async () => output().includes("status"));
  await Bun.sleep(100);
  const before = await read();
  for (const rows of [34, 20, 30]) {
    page.resize(80, rows);
    const from = output().length;
    deliver({ type: "terminal.resize", streamId: "st1", cols: 80, rows });
    await eventually(async () => output().length > from);
    await Bun.sleep(100);
    expect(await read()).toEqual(before);
  }
  page.dispose();
});

test("one line longer than a drawing may be still shows its end", async () => {
  await run('head -c 1500000 /dev/zero | tr "\\0" x; printf THE-END; sleep 60');
  await shows("THE-END");
  await open({ cols: 80, rows: 24, history: 5000 });
  await eventually(async () => output().includes("THE-END"));
  expect(output().length).toBeLessThan(1_200_000);
});

test("a narrower pane keeps the past it had, in more rows; a burst does not make it longer", async () => {
  const text = "of a line that takes more than one row once the pane is narrow, said here";
  await run(`i=0; while [ $i -lt 4000 ]; do i=$((i+1)); echo "row $i ${text}"; done; sleep 60`);
  await shows("row 4000 ");
  const { page, read } = await pageOf(100, 24);
  await open({ cols: 100, rows: 24, history: 900 });
  await eventually(async () => output().includes("row 4000 "));
  const first = Number((await read())[0]);
  page.resize(50, 24);
  const from = output().length;
  deliver({ type: "terminal.resize", streamId: "st1", cols: 50, rows: 24 });
  await eventually(async () => output().length > from);
  await Bun.sleep(200);
  const after = await read();
  expect(Number(after[0])).toBeLessThanOrEqual(first);
  expect(after.length).toBeLessThan(1100);
  expect(after).toEqual([...new Set(after)]);
  page.dispose();
});

test("a size asked while the stream opens is the one it opens with", async () => {
  await run("echo hi; sleep 60");
  const opening = open({ cols: 120, rows: 30 });
  deliver({ type: "terminal.resize", streamId: "st1", cols: 50, rows: 40 });
  await opening;
  const size = Bun.spawnSync(
    ["tmux", "-L", tmuxSocketFor(home.home), "display", "-p", "-t", "dp-t1", "#{pane_width}"],
    { stdout: "pipe" },
  ).stdout.toString();
  expect(size.trim()).toBe("50");
});

test("a pane that does not take its size is asked once more, and told in the log", async () => {
  await run("sleep 60");
  let asked = 0;
  tmux.resize = async () => {
    asked++;
    return { cols: 200, rows: 50 };
  };
  await open({ cols: 80, rows: 24 });
  expect(asked).toBe(2);
  expect(logs.find((l) => l.message.includes("did not take the size"))?.fields).toMatchObject({
    asked: "80x24",
    has: "200x50",
  });
});

test("the log counts the bytes typed and refused, and never says which", async () => {
  await run("cat");
  await open();
  const type = (text: string) =>
    deliver({
      type: "terminal.input",
      streamId: "st1",
      data: Buffer.from(text).toString("base64"),
    });
  allowed = false;
  await type("s3cret");
  allowed = true;
  await type("typed");
  await close();
  const closed = logs.find((l) => l.message === "terminal stream closed");
  expect(closed?.fields).toMatchObject({ typedBytes: 5, refusedBytes: 6 });
  expect(JSON.stringify(logs)).not.toContain("s3cret");
});
