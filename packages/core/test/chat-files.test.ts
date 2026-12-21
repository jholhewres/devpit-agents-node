import { afterEach, beforeEach, expect, test } from "bun:test";
import { link, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FileQuery, FileState } from "@devpit/protocol";
import { AllowList } from "../src/allowlist.ts";
import { ChatFiles, NamedFiles } from "../src/chat-files.ts";
import { tempHome } from "./helpers.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let ask: (query: FileQuery) => Promise<unknown>;
let named: NamedFiles;
let now = 0;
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
  named = new NamedFiles();
  said.length = 0;
  now = 0;
  new ChatFiles({
    node: {
      allowList,
      announce: () => {},
      on: ((_: string, handler: (query: FileQuery) => Promise<unknown>) => {
        ask = handler;
      }) as never,
      send: (message: unknown) => {
        said.push(message as FileState);
        return true;
      },
    },
    named,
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
const read = async (path: string, agentId = "ag1") => {
  await ask(query(path, agentId));
  return said.at(-1) as FileState;
};

test("a file the agent named comes as text; one it did not name, or another agent's, never", async () => {
  await writeFile(join(work, "README.md"), "# App\n\nHello");
  await writeFile(join(work, "notes.md"), "kept to itself");
  named.note("ag1", undefined, { kind: "text", text: `See ${join(work, "README.md")}.` });
  expect(await read(join(work, "README.md"))).toMatchObject({
    mediaType: "text/markdown",
    text: "# App\n\nHello",
    bytes: 12,
  });
  expect((await read(join(work, "notes.md"))).refused).toBe("not_allowed");
  expect((await read(join(work, "README.md"), "ag2")).refused).toBe("not_allowed");
  expect(said.every((s) => s.text === undefined || s.text === "# App\n\nHello")).toBe(true);
});

test("abuse case: a secret, a link, a file out of the allow-list or the scope is refused though named", async () => {
  await writeFile(join(work, ".env"), "TOKEN=x");
  await writeFile(join(root, "outside", "notes.md"), "private");
  await symlink(join(root, "outside", "notes.md"), join(work, "link.md"));
  const paths = [".env", "link.md"].map((name) => join(work, name));
  const outside = join(root, "outside", "notes.md");
  named.note("ag1", undefined, { kind: "tool_use", input: { file_path: paths[0] } });
  named.note("ag1", undefined, { kind: "text", text: `${paths[1]} and "${outside}"` });
  expect((await read(paths[0] as string)).refused).toBe("sensitive");
  expect((await read(paths[1] as string)).refused).toBe("not_allowed");
  expect((await read(outside)).refused).toBe("not_allowed");
  // A second name of a file elsewhere.
  await writeFile(join(root, "outside", "key.txt"), "secret");
  await link(join(root, "outside", "key.txt"), join(work, "notes.txt"));
  named.note("ag1", undefined, join(work, "notes.txt"));
  expect((await read(join(work, "notes.txt"))).refused).toBe("not_allowed");
  // Inside the allow-list, but not in the agent's scope.
  await mkdir(join(work, "src"));
  await writeFile(join(work, "other.md"), "x");
  named.note("ag3", { kind: "folders", folders: [join(work, "src")] }, `${join(work, "other.md")}`);
  expect((await read(join(work, "other.md"), "ag3")).refused).toBe("not_allowed");
  expect(said.some((s) => s.text !== undefined || s.data !== undefined)).toBe(false);
});

test("a picture comes whole up to its limit; a long text is cut; other kinds are not read", async () => {
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "binary"), Buffer.alloc(16)]);
  await writeFile(join(work, "shot.png"), png);
  await writeFile(join(work, "big.png"), Buffer.alloc(800 * 1024));
  await writeFile(join(work, "long.txt"), "a".repeat(600 * 1024));
  await writeFile(join(work, "tool.sh"), "echo");
  named.note(
    "ag1",
    undefined,
    ["shot.png", "big.png", "long.txt", "tool.sh"].map((n) => join(work, n)),
  );
  expect(await read(join(work, "shot.png"))).toMatchObject({
    mediaType: "image/png",
    data: png.toString("base64"),
  });
  expect((await read(join(work, "big.png"))).refused).toBe("too_large");
  const long = await read(join(work, "long.txt"));
  expect(long).toMatchObject({ truncated: true, bytes: 600 * 1024 });
  expect(long.text?.length).toBe(512 * 1024);
  expect((await read(join(work, "tool.sh"))).refused).toBe("not_supported");
  expect((await read(join(work, "gone.md"))).refused).toBe("not_allowed");
});

test("abuse case: asked too often, it answers that it is busy", async () => {
  await writeFile(join(work, "a.md"), "x");
  named.note("ag1", undefined, join(work, "a.md"));
  for (let i = 0; i < 30; i++) await ask(query(join(work, "a.md")));
  expect(said.filter((s) => s.text === "x")).toHaveLength(30);
  expect((await read(join(work, "a.md"))).refused).toBe("rate_limited");
  now = 61_000;
  expect((await read(join(work, "a.md"))).text).toBe("x");
});
