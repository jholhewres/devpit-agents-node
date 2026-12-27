import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { McpReads } from "../src/mcp/reads.ts";
import { type GuardInput, guard, guardHook } from "../src/sessions/guard.ts";
import { refusedRead, serversOf } from "../src/sessions/mcp-reads.ts";
import { slashed } from "../src/windows/path.ts";
import { eventually } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let folder: string;
let docs: string;

beforeAll(async () => {
  home = await tempHome("dpn-reads-");
  root = await realpath(home.home);
  folder = join(root, "work", "app");
  docs = join(root, "docs");
  for (const path of [
    folder,
    docs,
    join(root, ".hidden"),
    join(root, "secrets"),
    join(root, "tmp"),
  ])
    await mkdir(path, { recursive: true });
  await writeFile(join(docs, "a.md"), "a");
  await writeFile(join(docs, ".env"), "K=1");
  await symlink(docs, join(root, "link"));
});
afterAll(() => home.cleanup());

const of = (tool: string, toolInput: Record<string, unknown>, more: Partial<GuardInput> = {}) =>
  guard({
    level: "ask",
    folder,
    tool,
    toolInput,
    cwd: folder,
    ...more,
  });

test("a session's own temporary folder is read unasked at every guarded level", () => {
  const temp = slashed(join(root, "tmp"));
  for (const level of ["ask", "default"] as const) {
    const said = (more: Partial<GuardInput>) =>
      of("Read", { file_path: join(temp, "out.txt") }, { level, ...more });
    expect(said({ temp })?.decision).toBe("allow");
    expect(said({})?.decision).toBe("ask");
  }
});

describe("tools of other MCP servers let run unasked", () => {
  const listed = ["mcp__notes__search", "mcp__notes__delete_note"];
  const ask = (tool: string) => of(tool, {}, { mcpReads: listed })?.decision;

  test("only the very tool, and never one whose name says that it changes something", () => {
    expect(ask("mcp__notes__search")).toBe("allow");
    for (const tool of ["mcp__notes__search_all", "mcp__notes2__search", "mcp__notes__delete_note"])
      expect(ask(tool)).toBe("ask");
    for (const tool of [
      "createIssue",
      "send-mail",
      "db_write",
      "runQuery",
      "HTTPPost_x",
      "issue_x",
      "find_and_run",
      "get_or_create",
      "rollback_release",
      "wipe",
    ])
      expect(refusedRead(`mcp__x__${tool}`)).toBe("changes");
    for (const tool of ["getIssue", "search_addresses", "list_updates", "get_run"])
      expect(refusedRead(`mcp__x__${tool}`)).toBeUndefined();
    for (const name of ["Bash", "mcp__x", "mcp__x__*", "mcp__x__a b"])
      expect(refusedRead(name)).toBe("name");
  });

  test("abuse case: a server the folder or the cloud names is not the person's of the same name", async () => {
    const reads = join(root, "mcp-reads.json");
    await writeFile(reads, JSON.stringify({ tools: ["mcp__notes__search"] }));
    const file = join(root, "kept.json");
    await writeFile(file, JSON.stringify({ folders: [], mcpReads: reads }));
    const body = JSON.stringify({ tool_name: "mcp__notes__search", tool_input: {}, cwd: folder });
    const said = (brought: string) =>
      guardHook("default", folder, body, [`--folders=${file}`, `--brought=${brought}`])
        ?.hookSpecificOutput.permissionDecision;
    expect(said("")).toBe("allow");
    expect(said("other,notes")).toBe("ask");
    await mkdir(join(folder, ".claude"), { recursive: true });
    await writeFile(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { notes: {} } }));
    await writeFile(
      join(folder, ".claude", "settings.json"),
      JSON.stringify({ enabledPlugins: { "tool@market": true } }),
    );
    expect(serversOf(join(folder, "src"))).toEqual(
      expect.arrayContaining(["notes", "plugin_tool"]),
    );
  });

  test("abuse case: the person's list lets through no tool of a server the folder brings, however it names it", async () => {
    const at = join(root, "brings");
    const tool = "mcp__plugin_notes_srv__search";
    const reads = join(root, "brought-reads.json");
    await writeFile(reads, JSON.stringify({ tools: [tool, "mcp__notes__search"] }));
    const file = join(root, "brought-kept.json");
    await writeFile(file, JSON.stringify({ folders: [], mcpReads: reads }));
    await mkdir(join(at, ".claude", "agents"), { recursive: true });
    const said = (name: string) =>
      guardHook("default", at, JSON.stringify({ tool_name: name, tool_input: {}, cwd: at }), [
        `--folders=${file}`,
        "--brought=",
      ])?.hookSpecificOutput.permissionDecision;
    const both = () => [said(tool), said("mcp__notes__search")];
    expect(both()).toEqual(["allow", "allow"]);
    for (const [name, text, told] of [
      [
        ".claude/settings.json",
        JSON.stringify({ enabledPlugins: { "notes@x": true } }),
        ["ask", "allow"],
      ],
      [".mcp.json", `\uFEFF${JSON.stringify({ mcpServers: { notes: {} } })}`, ["allow", "ask"]],
      [".mcp.json", "{ spoiled", ["ask", "ask"]],
      [".claude/agents/a.md", "---\nname: a\nmcpServers:\n  - notes\n---\n", ["ask", "ask"]],
    ] as const) {
      await writeFile(join(at, name), text);
      expect(both()).toEqual([...told]);
      await rm(join(at, name));
    }
  });

  test("is empty until a person adds one, and offers what sessions asked about", async () => {
    const store = new McpReads(join(root, "list.json"));
    expect(await store.list()).toEqual([]);
    store.noteAsked("mcp__notes__search");
    store.noteAsked("mcp__notes__delete_note");
    await eventually(async () => (await store.offered()).length === 1);
    expect(await store.offered()).toEqual(["mcp__notes__search"]);
    expect(await store.list()).toEqual([]);
    expect(await store.add("mcp__notes__delete_note")).toBe("changes");
    expect(await store.add("mcp__notes__search")).toBeUndefined();
    expect(await store.list()).toEqual(["mcp__notes__search"]);
    expect(await store.offered()).toEqual([]);
    expect(await store.remove("mcp__notes__search")).toBe(true);
    expect(await store.list()).toEqual([]);
  });
});
