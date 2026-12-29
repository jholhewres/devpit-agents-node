import { expect, test } from "bun:test";
import { relative } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;

/** Every file `entry` loads as it starts, its own packages followed; what it imports on demand is not. */
async function loaded(entry: string): Promise<{ files: string[]; packages: string[] }> {
  const files = new Set<string>();
  const packages = new Set<string>();
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const visit = async (path: string): Promise<void> => {
    if (files.has(path)) return;
    files.add(path);
    // Types only are gone here, as they are from the binary.
    const source = (await Bun.file(path).text()).replace(/^#!.*/, "");
    for (const { kind, path: name } of transpiler.scanImports(source)) {
      if (kind !== "import-statement" || name.startsWith("node:") || name === "bun") continue;
      const found = Bun.resolveSync(name, new URL(".", `file://${path}`).pathname);
      if (found.startsWith(root) && !found.includes("node_modules/zod")) await visit(found);
      else packages.add(name);
    }
  };
  await visit(entry);
  return { files: [...files].map((f) => relative(root, f)).sort(), packages: [...packages] };
}

// A session's CLI starts a hook at every tool call and keeps a proxy open: with
// all of the node loaded each hook took 50 ms and each proxy 11 MB (docs/runtime.md).
test("a hook and the MCP proxy load only their own few files: no zod, no schema", async () => {
  const { files, packages } = await loaded(`${root}apps/daemon/src/main.ts`);
  expect(packages).toEqual([]);
  expect(files).toEqual([
    "apps/daemon/src/main.ts",
    "packages/core/src/canonical.ts",
    "packages/core/src/exec.ts",
    "packages/core/src/files.ts",
    "packages/core/src/git-places.ts",
    "packages/core/src/helpers.ts",
    "packages/core/src/sessions/git-programs.ts",
    "packages/core/src/sessions/guard.ts",
    "packages/core/src/sessions/hook-client.ts",
    "packages/core/src/sessions/levels.ts",
    "packages/core/src/sessions/line.ts",
    "packages/core/src/sessions/mcp-deletes.ts",
    "packages/core/src/sessions/mcp-reads.ts",
    "packages/core/src/sessions/proxy.ts",
    "packages/core/src/sessions/secret-names.ts",
    "packages/core/src/windows/acl.ts",
    "packages/core/src/windows/kernel.ts",
    "packages/core/src/windows/path.ts",
    "packages/core/src/windows/programs.ts",
    "packages/protocol/src/name.ts",
    "packages/protocol/src/tool-words.ts",
  ]);
});
