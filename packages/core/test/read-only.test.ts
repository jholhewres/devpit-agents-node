import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serversOf } from "../src/claude/trust.ts";
import { McpReads } from "../src/mcp/reads.ts";
import { type GuardInput, guard, guardHook, READ_FOLDERS } from "../src/sessions/guard.ts";
import { refusedRead } from "../src/sessions/mcp-reads.ts";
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
    onlyReads: true,
    openable: { home: root, listed: [], automatic: true },
    ...more,
  });

describe("a session that only reads", () => {
  test("edits nothing, whatever its level, and makes no copy to work in", () => {
    for (const level of ["read-only", "ask"] as const)
      for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"])
        expect(of(tool, { file_path: join(folder, "a.ts") }, { level })?.decision).toBe("deny");
    expect(of("Agent", { prompt: "x", isolation: "worktree" })?.decision).toBe("deny");
  });

  test("abuse case: a command goes unasked only where it is closed in", () => {
    expect(of("Bash", { command: "for f in *; do cat $f; done" })?.decision).toBe("ask");
    const sealed = (command: string) => `closed ${command}`;
    expect(of("Bash", { command: "rm -rf x" }, { sealed })).toMatchObject({
      decision: "allow",
      command: "closed rm -rf x",
    });
    // Not one that only reads: the shell changes nothing of it.
    expect(of("Bash", { command: "rm -rf x" }, { sealed, onlyReads: false })?.decision).toBe("ask");
    for (const tool of ["Monitor", "WebFetch", "mcp__notes__search", "Skill"])
      expect(of(tool, {}, { sealed })?.decision).toBe("ask");
  });

  test("abuse case: the hook closes a command in only for the shell the CLI has, and keeps its other arguments", async () => {
    const file = join(root, "folders.json");
    const seal = { shell: join(root, "seal", "bash"), nonce: "a".repeat(32) };
    await writeFile(file, JSON.stringify({ folders: [], level: "ask", ceiling: "full", seal }));
    const body = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "node 'a'", timeout: 5 },
      cwd: folder,
      permission_mode: "bypassPermissions",
    });
    const ask = (...flags: string[]) =>
      guardHook("ask", folder, body, [`--folders=${file}`, ...flags])?.hookSpecificOutput;
    const before = process.env.CLAUDE_CODE_SHELL;
    try {
      process.env.CLAUDE_CODE_SHELL = "/bin/bash";
      expect(ask("--only-reads")?.permissionDecision).toBe("ask");
      process.env.CLAUDE_CODE_SHELL = seal.shell;
      const said = ask("--only-reads");
      expect(said?.permissionDecision).toBe("allow");
      const { command, timeout } = (said?.updatedInput ?? {}) as {
        command: string;
        timeout: number;
      };
      expect(timeout).toBe(5);
      expect(
        command.startsWith(`[ "$DEVPIT_SEALED" = ${seal.nonce} ] || { exec '${seal.shell}'`),
      ).toBe(true);
      expect(command.endsWith("\nnode 'a'")).toBe(true);
      expect(ask()?.updatedInput).toBeUndefined();
      await writeFile(file, "spoiled");
      expect(ask("--only-reads")?.permissionDecision).toBe("ask");
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_SHELL;
      else process.env.CLAUDE_CODE_SHELL = before;
    }
  });

  test("what is closed is refused with how to ask for it, and a secret with none", () => {
    const outside = of("Read", { file_path: join(docs, "a.md") });
    expect(outside).toMatchObject({ decision: "deny", rule: "outside_folder" });
    expect(outside?.reason).toContain("read_folders");
    const secret = of("Read", { file_path: join(docs, ".env") }, { folders: [docs] });
    expect(secret).toMatchObject({ decision: "deny", rule: "secret" });
    for (const level of ["read-only", "ask"] as const)
      expect(
        of("Read", { file_path: join(docs, "a.md") }, { level, folders: [docs] }),
      ).toMatchObject({ decision: "allow" });
  });

  test("asks for folders once, and never for one a yes would not open", () => {
    const ask = (folders: unknown, more: Partial<GuardInput> = {}) =>
      of(READ_FOLDERS, { folders }, more)?.decision;
    expect(ask([docs])).toBe("ask");
    expect(ask([docs], { folders: [docs] })).toBeUndefined();
    expect(ask([docs], { openable: { home: root, listed: [], automatic: false } })).toBe("deny");
    expect(ask([docs], { openable: { home: root, listed: [docs], automatic: false } })).toBe("ask");
    const scope = [folder];
    expect(ask([docs], { openable: { home: root, listed: [docs], automatic: true, scope } })).toBe(
      "deny",
    );
    for (const never of [
      root,
      "/",
      "/etc",
      "docs",
      join(root, ".hidden"),
      join(root, "secrets"),
      join(root, "link"),
      join(root, "nowhere"),
      `${root}/docs/../.hidden`,
      7,
    ])
      expect(ask([docs, never])).toBe("deny");
    expect(ask([])).toBe("deny");
    expect(ask([docs], { openable: undefined })).toBe("deny");
  });
});

test("a session's own temporary folder is read unasked at every guarded level", () => {
  const temp = join(root, "tmp");
  for (const level of ["read-only", "ask", "default"] as const) {
    const said = (more: Partial<GuardInput>) =>
      of("Read", { file_path: join(temp, "out.txt") }, { level, onlyReads: false, ...more });
    expect(said({ temp })?.decision).toBe("allow");
    expect(said({})?.decision).toBe("ask");
  }
});

describe("tools of other MCP servers let run unasked", () => {
  const listed = ["mcp__notes__search", "mcp__notes__delete_note"];
  const ask = (tool: string) => of(tool, {}, { onlyReads: false, mcpReads: listed })?.decision;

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
