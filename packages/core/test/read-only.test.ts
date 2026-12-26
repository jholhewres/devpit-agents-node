import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { McpReads } from "../src/mcp/reads.ts";
import { type GuardInput, guard, guardHook, READ_FOLDERS } from "../src/sessions/guard.ts";
import { refusedRead, serversOf } from "../src/sessions/mcp-reads.ts";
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
    for (const command of ["for f in *; do cat $f; done", "ls", "git log"])
      expect(of("Bash", { command })).toMatchObject({ decision: "deny", rule: "command" });
    const sealed = (command: string) => `closed ${command}`;
    expect(of("Bash", { command: "rm -rf x" }, { sealed })).toMatchObject({
      decision: "allow",
      command: "closed rm -rf x",
    });
    // Not one that only reads: the shell changes nothing of it.
    expect(of("Bash", { command: "rm -rf x" }, { sealed, onlyReads: false })?.decision).toBe("ask");
    // Nobody is asked: what may do more than read is refused, with why.
    for (const [tool, rule] of [
      ["Monitor", "tool"],
      ["Skill", "tool"],
      ["WebFetch", "web"],
      ["mcp__notes__search", "other_server"],
    ] as const)
      expect(of(tool, {}, { sealed })).toMatchObject({ decision: "deny", rule });
    expect(
      of("mcp__notes__search", {}, { sealed, mcpReads: ["mcp__notes__search"] })?.decision,
    ).toBe("allow");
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
      expect(ask("--only-reads")?.permissionDecision).toBe("deny");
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
      expect(ask("--only-reads")?.permissionDecision).toBe("deny");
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

  test("abuse case: no tool shows what its shell passes over", async () => {
    const sealed = (command: string) => command;
    await writeFile(join(folder, ".env"), "K=1");
    await mkdir(join(folder, ".git"), { recursive: true });
    const config = join(folder, ".git", "config");
    await writeFile(config, "url = https://u:t@example.com/x");
    for (const input of [{ pattern: "." }, { pattern: ".", path: folder }])
      expect(of("Grep", input)).toMatchObject({ decision: "deny", rule: "secret" });
    await symlink(".", join(folder, "self"));
    expect(of("Grep", { pattern: ".", path: "self" })?.decision).toBe("deny");
    expect(of("Read", { file_path: config })?.decision).toBe("deny");
    await writeFile(config, "url = https://example.com/x");
    expect(of("Read", { file_path: config })).toBeUndefined();
    for (const command of [
      "git show HEAD:.env",
      "cd x; git show 'HEAD~1:conf/.env'",
      "git log -p -- .env",
      `git show HEAD:".env"`,
    ])
      expect(of("Bash", { command }, { sealed })).toMatchObject({ decision: "deny" });
    for (const command of [
      "git log -p -- src",
      "git show HEAD:src/a.ts",
      "cat .git/HEAD; echo a:password",
    ])
      expect(of("Bash", { command }, { sealed })?.decision).toBe("allow");
  });

  test("starts no agent that is defined to work in a copy", async () => {
    const agents = join(folder, ".claude", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, "a.md"), "---\nname: copier\nisolation: worktree\n---\n");
    await writeFile(join(agents, "b.md"), "---\nname: reader\n---\n");
    expect(of("Agent", { subagent_type: "copier" })?.decision).toBe("deny");
    expect(of("Agent", { subagent_type: "reader" })?.decision).not.toBe("deny");
    await writeFile(join(agents, "a.md"), "---\n{name: copier, isolation: worktree}\n---\n");
    expect(of("Agent", { subagent_type: "copier" })?.decision).toBe("deny");
    for (let i = 0; i < 501; i++) await writeFile(join(agents, `n${i}.md`), "");
    expect(of("Agent", { subagent_type: "reader" })?.decision).toBe("deny");
    expect(serversOf(folder)).toContain("*");
    await rm(agents, { recursive: true });
  });

  test("opens the folders its operator opened already, by the list or the scope, and no other", () => {
    const ask = (folders: unknown, more: Partial<GuardInput> = {}) =>
      of(READ_FOLDERS, { folders }, more)?.decision;
    // One this computer opens by itself is not one that anybody named.
    expect(ask([docs])).toBe("deny");
    expect(ask([docs], { folders: [docs] })).toBeUndefined();
    const named = { home: root, listed: [], automatic: true, scope: [folder, docs] };
    expect(ask([docs], { openable: named })).toBeUndefined();
    expect(ask([docs], { openable: { home: root, listed: [], automatic: false } })).toBe("deny");
    expect(
      ask([docs], { openable: { home: root, listed: [docs], automatic: false } }),
    ).toBeUndefined();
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
      expect(ask([docs, never], { openable: { ...named, scope: [root, "/etc"] } })).toBe("deny");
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
