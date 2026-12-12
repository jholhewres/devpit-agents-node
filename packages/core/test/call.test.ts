import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exec } from "../src/exec.ts";
import { maskTold } from "../src/mask.ts";
import type { ToolRequest } from "../src/sessions/action.ts";
import { callOf, checkoutOf } from "../src/sessions/call.ts";
import { tempHome } from "./helpers.ts";

const request = (tool: string, input: Record<string, unknown>, cut = false): ToolRequest => ({
  tool,
  cwd: "/w",
  input: Object.fromEntries(
    Object.entries(input).filter((e): e is [string, string] => typeof e[1] === "string"),
  ),
  shown: { input, cut },
});
const told = (asked: ToolRequest, partly = false) =>
  callOf(asked, { partly, checkout: {}, mask: maskTold });

describe("what the operator reads of a call", () => {
  test("a command is told whole, with its description and where it runs", () => {
    const command = Array.from({ length: 40 }, (_, i) => `echo line ${i}`).join("\n");
    const why = { level: "ask", rule: "command" } as const;
    expect(
      callOf(request("Bash", { command, description: "Says forty things" }), {
        partly: true,
        why,
        checkout: { branch: "feat/x", worktree: true },
        mask: maskTold,
      }),
    ).toEqual({
      tool: "Bash",
      description: "Says forty things",
      command,
      partly: true,
      folder: "/w",
      branch: "feat/x",
      worktree: true,
      why,
    });
  });

  test("an edit is told as what it changes; a file written whole, as its lines", () => {
    const edit = { file_path: "/w/a.ts", old_string: "a\nb\nc\n", new_string: "a\nB\nB2\nc\n" };
    expect(told(request("Edit", edit))).toMatchObject({
      file: "/w/a.ts",
      diff: " a\n-b\n+B\n+B2\n c",
    });
    expect(told(request("Edit", { ...edit, replace_all: true }))?.diff).toBe(
      "@@ every match\n a\n-b\n+B\n+B2\n c",
    );
    expect(told(request("Write", { file_path: "/w/b", content: "one\r\ntwo\n" }))?.diff).toBe(
      "+one\n+two",
    );
    expect(
      told(request("Edit", { file_path: "/w/b", old_string: "x", new_string: "" }))?.diff,
    ).toBe("-x");
    const edits = [
      { old_string: "a", new_string: "b" },
      { old_string: "c", new_string: "d" },
    ];
    expect(told(request("MultiEdit", { file_path: "/w/b", edits }))?.diff).toBe(
      "-a\n+b\n@@\n-c\n+d",
    );
  });

  test("a read names its file; any other tool, its arguments", () => {
    expect(told(request("Read", { file_path: "/etc/hosts", limit: 5 }))).toEqual({
      tool: "Read",
      file: "/etc/hosts",
      folder: "/w",
    });
    const sent = told(request("mcp__notes__send", { to: "ana", text: "a\nb", urgent: true }));
    expect(JSON.parse(sent?.input ?? "")).toEqual({ to: "ana", text: "a\nb", urgent: true });
  });

  test("a notebook's cell is told with what happens to it, never as lines added", () => {
    const cell = { notebook_path: "/w/a.ipynb", cell_id: "c3", edit_mode: "delete" };
    const call = told(request("NotebookEdit", { ...cell, new_source: "# Notes" }));
    expect(call).toMatchObject({ tool: "NotebookEdit", file: "/w/a.ipynb" });
    expect(call?.diff).toBeUndefined();
    expect(JSON.parse(call?.input ?? "")).toEqual({ ...cell, new_source: "# Notes" });
  });

  test("no secret is told, in any of it", () => {
    const secret = "h8Zk2pQ9" + "vLx7";
    const calls = [
      request("Bash", { command: `TOKEN=${secret} run`, description: `with token: ${secret}` }),
      request("Edit", { file_path: "/w/.env", old_string: "", new_string: `API_KEY=${secret}` }),
      request("Write", { file_path: "/w/.env", content: `A=1\nDB_PASSWORD="${secret}"\n` }),
      request("mcp__x__y", {
        headers: { Authorization: `Bearer ${secret}` },
        env: [{ name: "API_TOKEN", value: secret }],
        nested: { password: secret, list: [{ client_secret: secret }] },
      }),
      request("mcp__x__y", {
        credentials: { user: "svc", value: secret, more: [{ raw: secret }] },
      }),
    ];
    for (const call of calls) {
      const said = JSON.stringify(told(call));
      expect(said).toContain("[hidden]");
      expect(said).not.toContain(secret);
    }
    // One at the place where the text is cut is hidden whole, not left in part.
    const long = `${"x ".repeat(8188)} TOKEN=${secret.repeat(40)}`;
    expect(told(request("Bash", { command: long }))?.command).not.toContain("h8Zk");
  });

  test("what does not fit is cut, and said to be", () => {
    const command = "echo a\n".repeat(5000);
    const long = told(request("Bash", { command }));
    expect(long?.command).toBe(command.slice(0, 16_384));
    expect(long?.cut).toEqual(["command"]);
    expect(told(request("Write", { file_path: "/w/a", content: command.repeat(2) }))?.cut).toEqual([
      "diff",
    ]);
    // Cut on its way to the node, or not sent at all.
    expect(told(request("Write", { file_path: "/w/a", content: "a" }, true))?.cut).toEqual([
      "diff",
    ]);
    expect(told({ ...request("mcp__x__y", {}), shown: { cut: true } })).toEqual({
      tool: "mcp__x__y",
      cut: ["input"],
      folder: "/w",
    });
  });

  test("abuse case: what hides or turns the text around it is shown as what it is", () => {
    const command = "echo a ‮ b \u001b[2K​\rrm";
    expect(told(request("Bash", { command }))?.command).toBe(
      "echo a \\u{202e} b \\u{1b}[2K\\u{200b}\\u{d}rm",
    );
  });
});

describe("where a call runs", () => {
  let home: Awaited<ReturnType<typeof tempHome>>;
  let root: string;
  beforeAll(async () => {
    home = await tempHome("dpn-call-");
    root = await realpath(home.home);
    const git = (args: string[], cwd: string) =>
      exec(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        timeoutMs: 10_000,
      });
    await mkdir(join(root, "repo", "src"), { recursive: true });
    await git(["init", "-b", "main"], join(root, "repo"));
    await git(["commit", "--allow-empty", "-m", "one"], join(root, "repo"));
    await git(["worktree", "add", "-b", "feat/x", join(root, "tree")], join(root, "repo"));
  });
  afterAll(() => home.cleanup());
  const anywhere = () => true;

  test("its branch is told from any folder of the repository, and whether it is a worktree apart", () => {
    expect(checkoutOf(join(root, "repo", "src"), anywhere)).toEqual({ branch: "main" });
    expect(checkoutOf(join(root, "tree"), anywhere)).toEqual({ branch: "feat/x", worktree: true });
  });

  test("abuse case: nothing is read outside the folders the node may open, nor from a pipe", async () => {
    const only = (folder: string) => (path: string) => path.startsWith(join(root, folder));
    expect(checkoutOf(join(root, "tree"), only("tree"))).toEqual({ worktree: true });
    expect(checkoutOf(join(root, "repo", "src"), only("repo/src"))).toEqual({});
    // Nor through a link, at the file or at the folder.
    for (const [name, at, to] of [
      ["file", ".git/HEAD", "../../repo/.git/HEAD"],
      ["folder", ".git", "../repo/.git"],
    ] as const) {
      await mkdir(join(root, name, at === ".git" ? "" : ".git"), { recursive: true });
      await symlink(to, join(root, name, at));
      expect(checkoutOf(join(root, name), only(name))).toEqual({});
    }
    await mkdir(join(root, "through"));
    await symlink("../repo/.git", join(root, "through", "link"));
    await writeFile(join(root, "through", ".git"), "gitdir: link\n");
    expect(checkoutOf(join(root, "through"), only("through"))).toEqual({});
    const bad = join(root, "bad");
    await mkdir(join(bad, ".git"), { recursive: true });
    await exec(["mkfifo", join(bad, ".git", "HEAD")], { cwd: root, timeoutMs: 5000 });
    expect(checkoutOf(bad, anywhere)).toEqual({});
    await mkdir(join(root, "odd", ".git"), { recursive: true });
    await writeFile(join(root, "odd", ".git", "HEAD"), "ref: refs/heads/a b‮\n");
    expect(checkoutOf(join(root, "odd"), anywhere)).toEqual({});
  });
});
