import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { SpecialistMissing } from "@devpit/protocol";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { gitAway } from "../git-places.ts";
import { NO_HOOKS } from "../windows/programs.ts";
import { SpecialistRefused } from "./signed.ts";

const GIT_MS = 2 * 60_000;
/** The most that is copied: of the project's own files, and of its dependencies. */
const MOST_SOURCE = 1024 ** 3;
const MOST_DEPENDENCIES = 2 * 1024 ** 3;
const MOST_FILES = 300_000;
const AT_ONCE = 16;

/** How a project's tests run one file, and what they run in. */
export type Runner = { runtime: string | { language: "node" | "go" }; test: string };

/** Git with none of a repository's hooks or watchers, nor what it puts in place of its objects. */
export const SAFE_GIT = [
  "git",
  "--no-replace-objects",
  "-c",
  NO_HOOKS,
  "-c",
  "core.fsmonitor=false",
];
/** Runs with none of the operator's or the project's git settings, filters or hooks. */
export const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_AUTHOR_NAME: "devpit",
  GIT_AUTHOR_EMAIL: "node@localhost",
  GIT_COMMITTER_NAME: "devpit",
  GIT_COMMITTER_EMAIL: "node@localhost",
};

/** Go's tests of one file's package, from the module nearest it. */
const GO_TEST =
  'd=$(dirname -- "$DEVFLOW_EXPLOIT"); m=$d; while [ "$m" != . ] && [ ! -f "$m/go.mod" ]; do m=$(dirname -- "$m"); done; p=.; [ "$d" = "$m" ] || { [ "$m" = . ] && p=./$d || p=./${d#"$m"/}; }; cd -- "$m" && go test -v -run "$DEVFLOW_EXPLOIT_TEST" "$p"';

const read = (path: string) =>
  lstat(path).then(
    (is) => (is.isFile() && is.size <= 1024 * 1024 ? readFile(path, "utf8") : undefined),
    () => undefined,
  );
const isFolder = (path: string) =>
  lstat(path).then(
    (is) => is.isDirectory(),
    () => false,
  );

const DEPENDENCIES = ["node_modules", "vendor", ".venv", "venv"];

/** How this project's tests run; undefined for one this Specialist does not know. */
export async function runnerOf(folder: string): Promise<Runner | SpecialistMissing> {
  if (await read(join(folder, "go.mod"))) return { runtime: { language: "go" }, test: GO_TEST };
  const manifest = await read(join(folder, "package.json"));
  if (manifest) {
    let pkg: Record<string, unknown> = {};
    try {
      pkg = Object(JSON.parse(manifest));
    } catch {
      // Not read: it then names no runner.
    }
    const has = (name: string) =>
      ["dependencies", "devDependencies"].some((key) => Object.hasOwn(Object(pkg[key]), name));
    for (const [name, run] of [
      ["vitest", "vitest run"],
      ["jest", "jest"],
    ] as const)
      if (has(name))
        return (await isFolder(join(folder, "node_modules")))
          ? { runtime: { language: "node" }, test: `npx --no-install ${run} "$DEVFLOW_EXPLOIT"` }
          : {
              code: "dependencies",
              message: "The project's dependencies are not installed: there is no node_modules.",
            };
  }
  for (const venv of [".venv", "venv"]) {
    const libs = await readdir(join(folder, venv, "lib")).catch(() => []);
    const python = libs.map((name) => /^python(3\.\d{1,2})$/.exec(name)?.[1]).find(Boolean);
    if (python) return { runtime: `python-${python}`, test: 'python -m pytest "$DEVFLOW_EXPLOIT"' };
  }
  return {
    code: "language",
    message:
      "No test runner this Specialist knows was found: Jest or Vitest, pytest in a .venv, or Go.",
  };
}

async function hasLink(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && (await hasLink(join(dir, entry.name)))) return true;
  }
  return false;
}

/** Why the folder is not a repository whose history is all its own; undefined when it is. */
export async function repositoryProblem(folder: string): Promise<SpecialistMissing | undefined> {
  const git = join(folder, ".git");
  const problem = (message: string) => ({ code: "repository", message });
  if (!(await isFolder(git)))
    return problem("Choose the top folder of a git repository, not a linked copy of one.");
  // A link or borrowed objects could bring another repository's code in.
  for (const name of ["HEAD", "config", "objects", "refs", "packed-refs", "commondir"]) {
    const is = await lstat(join(git, name)).catch(() => undefined);
    if (is?.isSymbolicLink() || (is && name === "commondir"))
      return problem("This repository keeps its history elsewhere, which is not read.");
  }
  if (gitAway(folder))
    return problem("This repository keeps its history elsewhere, which is not read.");
  for (const name of ["objects", "refs"])
    if (await hasLink(join(git, name)))
      return problem("This repository keeps its history elsewhere, which is not read.");
  for (const name of ["alternates", "http-alternates"])
    if (await lstat(join(git, "objects", "info", name)).catch(() => undefined))
      return problem("This repository borrows another one's history, which is not read.");
  return undefined;
}

/** devflow's and the CLI's own settings: the project's would choose what runs. */
const SETTINGS = [".devflow", ".devpit", ".claude", "devflow.yaml", "devflow.lock", ".mcp.json"];

/**
 * A copy of the project's last commit for the attack to work on, with its
 * dependencies beside it. The project itself is only read.
 */
export async function copyProject(
  folder: string,
  to: string,
  settings: Record<string, string>,
  env: Record<string, string | undefined>,
  paths: string[],
  /** Whether the run was stopped meanwhile. */
  stopped: () => boolean = () => false,
  run: Exec = defaultExec,
): Promise<{ commit: string }> {
  const problem = await repositoryProblem(folder);
  if (problem) throw new SpecialistRefused(problem.code, problem.message);
  const git = async (cwd: string, ...args: string[]) => {
    const done = await run([...SAFE_GIT, ...args], {
      cwd,
      env: { ...env, ...GIT_ENV },
      timeoutMs: GIT_MS,
      maxBytes: 64 * 1024 * 1024,
    });
    return done;
  };
  const must = async (cwd: string, ...args: string[]) => {
    const done = await git(cwd, ...args);
    if (done.code !== 0)
      throw new SpecialistRefused("repository", "The repository's last commit could not be read.");
    return done.stdout.trim();
  };
  await must(
    "/",
    "clone",
    "--quiet",
    "--depth=1",
    "--no-tags",
    "--no-checkout",
    "--template=",
    "--",
    `file://${encodeURI(folder)}`,
    to,
  );
  const commit = await must(to, "rev-parse", "HEAD");
  // A few small objects may be named over and over: weighed before any is written.
  const files = (await must(to, "ls-tree", "-r", "-l", "HEAD")).split("\n");
  const bytes = files.reduce((sum, file) => sum + (Number(file.split(/\s+/)[3]) || 0), 0);
  if (files.length > MOST_FILES || bytes > MOST_SOURCE)
    throw new SpecialistRefused(
      "too_large",
      "The project is larger than this Specialist copies (1 GB).",
    );
  await must(to, "checkout", "--quiet", "--force", "HEAD");
  for (const path of paths)
    if ((await git(to, "cat-file", "-e", `HEAD:${path.replace(/\/+$/, "")}`)).code !== 0)
      throw new SpecialistRefused("path_missing", "A chosen path is not in the last commit.");
  await must(to, "rm", "-r", "-f", "--quiet", "--ignore-unmatch", "--", ...SETTINGS);
  for (const name of SETTINGS) await rm(join(to, name), { recursive: true, force: true });
  for (const [name, text] of Object.entries(settings)) {
    await mkdir(join(to, name, ".."), { recursive: true });
    await writeFile(join(to, name), text);
  }
  await must(to, "add", "--force", "--", ...Object.keys(settings));
  await must(to, "commit", "--quiet", "--no-gpg-sign", "-m", "devpit: what the attack runs with");
  await must(to, "remote", "remove", "origin");
  const left = { bytes: MOST_DEPENDENCIES, files: MOST_FILES };
  for (const name of DEPENDENCIES) {
    const from = join(folder, name);
    if (!(await isFolder(from)) || (await lstat(join(to, name)).catch(() => undefined))) continue;
    await copyTree(from, join(to, name), left, stopped);
  }
  return { commit };
}

/**
 * Copies, sharing the blocks where the disk can; never a link to the project's
 * own files. Each file is weighed by what it says it holds, before it is copied.
 */
async function copyTree(
  from: string,
  to: string,
  left: { bytes: number; files: number },
  stopped: () => boolean,
): Promise<void> {
  await mkdir(to);
  const entries = await readdir(from, { withFileTypes: true });
  const folders: string[] = [];
  const one = async (entry: (typeof entries)[number]) => {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) folders.push(entry.name);
    // As it is: it leads nowhere inside the sandbox.
    else if (entry.isSymbolicLink()) await symlink(await readlink(source), target);
    else if (entry.isFile()) {
      left.files--;
      left.bytes -= (await lstat(source)).size;
      if (left.files < 0 || left.bytes < 0)
        throw new SpecialistRefused(
          "too_large",
          "The project's dependencies are larger than this Specialist copies (2 GB).",
        );
      await copyFile(source, target, constants.COPYFILE_FICLONE);
    }
  };
  for (let i = 0; i < entries.length; i += AT_ONCE) {
    if (stopped()) throw new SpecialistRefused("cancelled", "The run was stopped.");
    await Promise.all(entries.slice(i, i + AT_ONCE).map(one));
  }
  for (const name of folders) await copyTree(join(from, name), join(to, name), left, stopped);
}
