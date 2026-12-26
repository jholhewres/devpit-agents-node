import { afterEach, beforeEach, expect, test } from "bun:test";
import { constants } from "node:fs";
import {
  appendFile,
  link,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { AgentScope, FileQuery, FileState } from "@devpit/protocol";
import { AllowList } from "../src/allowlist.ts";
import { ChatFiles, NO_LINK, TouchedFiles } from "../src/chat-files.ts";
import { watchChanges } from "../src/watch.ts";
import { tempHome } from "./helpers.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let ask: (query: FileQuery) => Promise<unknown>;
let touched: TouchedFiles;
let now = 0;
/** The longest message the connection takes. */
let most = Number.POSITIVE_INFINITY;
const said: FileState[] = [];

beforeEach(async () => {
  tmp = await tempHome("devpit-chat-files-");
  root = await realpath(tmp.home);
  work = join(root, "work", "app");
  await mkdir(join(root, "outside"), { recursive: true });
  await mkdir(work, { recursive: true });
  const nodeHome = join(root, "node");
  await mkdir(nodeHome, { recursive: true, mode: 0o700 });
  const allowList = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user"));
  await allowList.setAutomatic(false);
  await allowList.add(work);
  touched = new TouchedFiles();
  for (const agent of ["ag1", "ag2"]) touched.scoped(agent, undefined);
  said.length = 0;
  now = 0;
  most = Number.POSITIVE_INFINITY;
  new ChatFiles({
    node: {
      allowList,
      announce: () => {},
      on: ((_: string, handler: (query: FileQuery) => Promise<unknown>) => {
        ask = handler;
      }) as never,
      send: (message: unknown) => {
        if (JSON.stringify(message).length > most) return false;
        said.push(message as FileState);
        return true;
      },
    },
    touched,
    now: () => now,
  });
});
afterEach(() => tmp.cleanup());

const query = (path: string, agentId = "ag1"): FileQuery => ({
  v: 1,
  type: "file.query",
  queryId: "q1",
  agentId,
  path,
});
const touch = (path: string, agentId = "ag1", tool = "Read") =>
  touched.touch(agentId, { tool, path });
const only = (...folders: string[]): AgentScope => ({ kind: "folders", folders });
const read = async (path: string, agentId = "ag1") => {
  await ask(query(path, agentId));
  return said.at(-1) as FileState;
};

test("a file the agent touched comes as text; one it did not touch, or another agent's, never", async () => {
  await writeFile(join(work, "README.md"), "# App\n\nHello");
  await writeFile(join(work, "notes.md"), "kept to itself");
  touch(join(work, "README.md"));
  expect(await read(join(work, "README.md"))).toMatchObject({
    mediaType: "text/markdown",
    text: "# App\n\nHello",
    bytes: 12,
  });
  expect((await read(join(work, "notes.md"))).refused).toBe("not_allowed");
  expect((await read(join(work, "README.md"), "ag2")).refused).toBe("not_allowed");
  expect(said.every((s) => s.text === undefined || s.text === "# App\n\nHello")).toBe(true);
});

test("abuse case: a secret, a link, a file out of the allow-list or the scope is refused though touched", async () => {
  await writeFile(join(work, ".env"), "TOKEN=x");
  await writeFile(join(root, "outside", "notes.md"), "private");
  await symlink(join(root, "outside", "notes.md"), join(work, "link.md"));
  const paths = [".env", "link.md"].map((name) => join(work, name));
  const outside = join(root, "outside", "notes.md");
  for (const path of [...paths, outside]) touch(path);
  expect((await read(paths[0] as string)).refused).toBe("sensitive");
  expect((await read(paths[1] as string)).refused).toBe("not_allowed");
  expect((await read(outside)).refused).toBe("not_allowed");
  // A second name of a file elsewhere.
  await writeFile(join(root, "outside", "key.txt"), "secret");
  await link(join(root, "outside", "key.txt"), join(work, "notes.txt"));
  touch(join(work, "notes.txt"));
  expect((await read(join(work, "notes.txt"))).refused).toBe("not_allowed");
  // Inside the allow-list, but not in the agent's scope.
  await mkdir(join(work, "src"));
  await writeFile(join(work, "other.md"), "x");
  touched.scoped("ag3", only(join(work, "src")));
  touch(join(work, "other.md"), "ag3");
  expect((await read(join(work, "other.md"), "ag3")).refused).toBe("not_allowed");
  expect(said.some((s) => s.text !== undefined || s.data !== undefined)).toBe(false);
});

test("a picture comes whole up to its limit; a long text is cut; other kinds are not read", async () => {
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "binary"), Buffer.alloc(16)]);
  await writeFile(join(work, "shot.png"), png);
  await writeFile(join(work, "big.png"), Buffer.alloc(800 * 1024));
  await writeFile(join(work, "long.txt"), "word ".repeat(122_880));
  await writeFile(join(work, "tool.sh"), "echo");
  for (const name of ["shot.png", "big.png", "long.txt", "tool.sh"]) touch(join(work, name));
  expect(await read(join(work, "shot.png"))).toMatchObject({
    mediaType: "image/png",
    data: png.toString("base64"),
  });
  expect((await read(join(work, "big.png"))).refused).toBe("too_large");
  const long = await read(join(work, "long.txt"));
  expect(long).toMatchObject({ truncated: true, bytes: 600 * 1024 });
  expect(long.text).toBe("word ".repeat(104_857));
  expect((await read(join(work, "tool.sh"))).refused).toBe("not_supported");
  expect((await read(join(work, "gone.md"))).refused).toBe("not_allowed");
});

test("abuse case: asked too often, it answers that it is busy", async () => {
  await writeFile(join(work, "a.md"), "x");
  touch(join(work, "a.md"));
  for (let i = 0; i < 30; i++) await ask(query(join(work, "a.md")));
  expect(said.filter((s) => s.text === "x")).toHaveLength(30);
  expect((await read(join(work, "a.md"))).refused).toBe("rate_limited");
  now = 61_000;
  expect((await read(join(work, "a.md"))).text).toBe("x");
});

test("only a tool that reads or writes a file counts, with a path of its own", async () => {
  const path = join(work, "a.md");
  await writeFile(path, "x");
  for (const tool of ["Bash", "Grep", "mcp__s__Read", "", undefined])
    touched.touch("ag1", { tool, path });
  for (const odd of ["a.md", `see ${path}`, [path], undefined])
    touched.touch("ag1", { tool: "Read", path: odd });
  expect((await read(path)).refused).toBe("not_allowed");
  touch(path, "ag1", "Write");
  expect((await read(path)).text).toBe("x");
});

test("abuse case: a file or its folder swapped for a link after it was read is refused", async () => {
  const [file, inner] = [join(work, "a.md"), join(work, "docs", "b.md")];
  await mkdir(join(work, "docs"));
  for (const path of [file, inner]) {
    await writeFile(path, "mine");
    touch(path);
    expect((await read(path)).text).toBe("mine");
  }
  await writeFile(join(root, "outside", "b.md"), "private");
  await rm(file);
  await symlink(join(root, "outside", "b.md"), file);
  await rename(join(work, "docs"), join(work, "was"));
  await symlink(join(root, "outside"), join(work, "docs"));
  for (const path of [file, inner]) expect((await read(path)).refused).toBe("not_allowed");
  expect(said.some((s) => s.text === "private")).toBe(false);
});

test.if(process.platform !== "win32")(
  "abuse case: a folder that keeps turning into a link and back gives nothing from outside",
  async () => {
    const [docs, was] = [join(work, "docs"), join(work, "was")];
    await mkdir(docs);
    await writeFile(join(docs, "b.md"), "mine");
    await writeFile(join(root, "outside", "b.md"), "private");
    touch(join(docs, "b.md"));
    // In one process: a shell is too slow to be on time between two checks.
    const swap = Bun.spawn([
      process.execPath,
      "-e",
      `const { renameSync, symlinkSync, unlinkSync } = require("node:fs");
      const [docs, was, outside] = process.argv.slice(-3);
      for (;;) {
        renameSync(docs, was);
        symlinkSync(outside, docs);
        unlinkSync(docs);
        renameSync(was, docs);
      }`,
      docs,
      was,
      join(root, "outside"),
    ]);
    try {
      for (let i = 0; i < 20_000; i++) {
        now += 60_000;
        await ask(query(join(docs, "b.md")));
      }
    } finally {
      swap.kill();
      await swap.exited;
    }
    // After so many changes a Mac tells of the next ones late, those of other tests too.
    const quiet = join(root, "quiet");
    await writeFile(quiet, "");
    let told = false;
    const stop = watchChanges(quiet, () => {
      told = true;
    });
    for (let i = 0; i < 500 && !told; i++) {
      await appendFile(quiet, "x");
      await Bun.sleep(20);
    }
    stop();
    expect(said.some((s) => s.text === "private")).toBe(false);
  },
  30_000,
);

test.if(process.platform === "darwin" || process.platform === "linux")(
  "the system opens no file through a link: a Mac at any place of the path, Linux at its end",
  async () => {
    await writeFile(join(root, "outside", "b.md"), "private");
    await writeFile(join(work, "b.md"), "mine");
    await symlink(join(root, "outside"), join(work, "docs"));
    await symlink(join(root, "outside", "b.md"), join(work, "link.md"));
    const opens = (path: string) =>
      open(path, constants.O_RDONLY | NO_LINK).then(
        (file) => file.close().then(() => "opened"),
        (error: NodeJS.ErrnoException) => error.code,
      );
    expect(await opens(join(work, "b.md"))).toBe("opened");
    expect(await opens(join(work, "link.md"))).toBe("ELOOP");
    if (process.platform === "darwin")
      expect(await opens(join(work, "docs", "b.md"))).toBe("ELOOP");
  },
);

test("the scope an agent has now holds for what it touched before", async () => {
  const path = join(work, "a.md");
  await mkdir(join(work, "src"));
  await writeFile(path, "x");
  touch(path);
  expect((await read(path)).text).toBe("x");
  touched.scoped("ag1", only(join(work, "src")));
  expect((await read(path)).refused).toBe("not_allowed");
  touch(path);
  expect((await read(path)).refused).toBe("not_allowed");
});

test("abuse case: a file touched before the agent's scope is known waits for it", async () => {
  const path = join(work, "a.md");
  await writeFile(path, "x");
  // As when a node starts again and takes an older session back.
  touch(path, "back");
  expect((await read(path, "back")).refused).toBe("not_allowed");
  touched.scoped("back", only(join(work, "src")));
  expect((await read(path, "back")).refused).toBe("not_allowed");
  touched.scoped("back", undefined);
  expect((await read(path, "back")).text).toBe("x");
  // Forgotten behind many others, it is not known again by a touch alone.
  for (let i = 0; i < 64; i++) touched.scoped(`other${i}`, undefined);
  touch(path, "back");
  expect((await read(path, "back")).refused).toBe("not_allowed");
});

test("abuse case: a secret in a file's text is hidden, and files that often hold one do not open", async () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
  const key = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
  const notes = join(work, "notes.md");
  await writeFile(notes, `Deploy with ${token}\n${key}\nDone.\n`);
  touch(notes);
  const { text } = await read(notes);
  expect(text).toStartWith("Deploy with [hidden]");
  expect(text).toEndWith("Done.\n");
  expect(text).not.toContain(body);
  // One the limit cuts in two is left out whole.
  const long = join(work, "long.log");
  await writeFile(long, `${"word ".repeat(104_856)}${token} end`);
  touch(long);
  expect((await read(long)).text).not.toContain("ghp_");
  const names = [
    ".mcp.json",
    "settings.local.json",
    "local.settings.json",
    "appsettings.Production.json",
    "firebase-adminsdk-ab12.json",
    "gcp-key.json",
    "sftp.json",
    "env.json",
    "cookies.txt",
    "recovery-codes.txt",
    "backup-codes.txt",
    "seed-phrase.txt",
    "wallet.json",
    "storageState.json",
    "prod.tfvars.json",
    "senhas.txt",
    "senha-do-banco.md",
    "minhasenha.txt",
    "segredos.json",
    "credenciais.csv",
    "chave de api.txt",
    "chave_secreta.md",
    "chaves.json",
    "chave-da-api.txt",
    "senhas2024.txt",
    "códigos de recuperação.txt",
    "codigos-de-recuperacao.txt",
  ];
  for (const name of names) {
    await writeFile(join(work, name), "{}");
    touch(join(work, name));
    now += 60_000;
    expect([name, (await read(join(work, name))).refused]).toEqual([name, "sensitive"]);
  }
  for (const name of [
    "keyboard.md",
    "package.json",
    "report.csv",
    "cookies-policy.md",
    "keys.en.json",
    "key-results.csv",
    "appsettings.schema.json",
    "resenha.md",
    "desenha.md",
    "palavras-chave.md",
    "código.md",
  ]) {
    await writeFile(join(work, name), "{}");
    touch(join(work, name));
    now += 60_000;
    expect([name, (await read(join(work, name))).text]).toEqual([name, "{}"]);
  }
});

test("a file always gets an answer: too large once written out, or no text at all", async () => {
  const [odd, binary] = [join(work, "odd.log"), join(work, "binary.log")];
  await writeFile(odd, "\u0001 ".repeat(200_000));
  await writeFile(binary, Buffer.from([0x61, 0, 0x62]));
  for (const path of [odd, binary]) touch(path);
  most = 1024 * 1024;
  expect(await read(odd)).toMatchObject({ refused: "too_large" });
  expect((await read(binary)).refused).toBe("not_supported");
});

test("abuse case: a text that is all names of secrets holds the node for little time", async () => {
  for (const [i, piece] of ["senha=>", "password=>", "token='${x", "**senha**: a1 "].entries()) {
    const path = join(work, `slow${i}.log`);
    await writeFile(path, piece.repeat(Math.ceil((512 * 1024) / piece.length)));
    touch(path);
    const from = performance.now();
    const answer = await read(path);
    expect(performance.now() - from).toBeLessThan(2500);
    expect(answer.truncated).toBe(true);
  }
}, 30_000);
