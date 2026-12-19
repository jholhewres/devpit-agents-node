/**
 * Shows that each abuse case here needs the protection it is about: that one is
 * taken out of the source, its tests run, and they must fail. It changes the
 * checkout it runs in and puts it back, so it runs in the CI alone.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ways } from "./place.ts";

const ROOT = join(import.meta.dir, "../../../..");
const HERE = "packages/core/test/windows";
const PROTOCOL = "packages/protocol/test/paths.test.ts";
const TRUST = "packages/core/test/trust.test.ts";
const PLACES = "packages/core/test/git-places.test.ts";

type Case = {
  /** What is taken out. */
  without: string;
  test: string;
  /** The tests that must fail, each by a part of its name no other has. */
  fails: string[];
  /** A file of `packages/core/src`, what is in it once, and what goes in its place. */
  edits: [file: string, from: string, to: string][];
  /** Its failure must name every way to write a path. */
  everyWay?: boolean;
};

const AS_WRITTEN: Case["edits"][number] = [
  "windows/path.ts",
  "  const start = readPath(windowsFrom(process.cwd(), path));\n",
  '  if (path) return path.replaceAll("\\\\", "/");\n  const start = readPath(windowsFrom(process.cwd(), path));\n',
];
const ANY_ACCOUNT: Case["edits"][number] = [
  "windows/programs.ts",
  "export function onlyOurs(path: string): boolean {\n",
  "export function onlyOurs(path: string): boolean {\n  if (path) return true;\n",
];
const SYSTEM_READ: Case["edits"][number] = ["sessions/word.ts", "    !SYSTEM.test(real) &&\n", ""];

const CASES: Case[] = [
  {
    without: "the one form a path travels in",
    test: PROTOCOL,
    fails: ["no other form of a Windows path is taken"],
    edits: [
      [
        "../../protocol/src/envelope.ts",
        String.raw`[A-Z]:(?:\/[^/\\:*?"<>|\0]*[^/\\:*?"<>|\0. ])+`,
        "[A-Za-z]:.*",
      ],
    ],
  },
  {
    without: "resolving a path, and comparing it with the folders allowed",
    test: "paths.test.ts",
    fails: ["no way of writing a path leads out of the allowed folder"],
    edits: [
      AS_WRITTEN,
      ["allowlist.ts", 'typeof path !== "string" || !isAbsolute(path)', 'typeof path !== "string"'],
      [
        "allowlist.ts",
        "if (within(real, folder)) return { ok: true",
        "if (real) return { ok: true",
      ],
    ],
    everyWay: true,
  },
  {
    without: "resolving a path, and comparing it with the agent's scope",
    test: "paths.test.ts",
    fails: ["nor out of an agent's scope"],
    edits: [
      AS_WRITTEN,
      [
        "scope.ts",
        "return root !== undefined && within(real, root);",
        "return root !== undefined;",
      ],
    ],
    everyWay: true,
  },
  {
    without: "comparing what a tool is given with the session's folder",
    test: "paths.test.ts",
    fails: ["a read, an edit or a command by any of them is asked about"],
    edits: [
      [
        "sessions/guard.ts",
        "return real !== undefined && [folder].flat().some((root) => within(real, root));",
        "return real !== undefined;",
      ],
    ],
  },
  {
    without: "reading a glob for its way out",
    test: "paths.test.ts",
    fails: ["a glob that spells a way out is asked about"],
    edits: [["sessions/guard.ts", "if (leavesBase(pattern) ||", "if ("]],
  },
  {
    without: "judging a secret by the name the disk gives it",
    test: "paths.test.ts",
    fails: ["a secret is known by each name Windows opens it by"],
    edits: [
      [
        "sessions/guard.ts",
        "secretName(path) || secretName(tryCanonical(from(cwd, path)) ?? path);",
        "secretName(path);",
      ],
    ],
  },
  {
    without: "asking about a command the node does not know",
    test: "commands.test.ts",
    fails: ["another shell or script host called from Bash is asked about"],
    edits: [
      ["sessions/guard.ts", "if (!there) return ASKED;", "if (!there) return undefined;"],
      ["sessions/guard.ts", "if (!commands) return ASKED;", "if (!commands) return undefined;"],
    ],
  },
  {
    without: "telling Windows' own programs from those of the same name",
    test: "commands.test.ts",
    fails: ["programs of Windows with a read's name are asked about"],
    edits: [
      [
        "sessions/guard.ts",
        'if (windows) for (const name of ["find", "sort", "tree"]) delete READ_ONLY[name];\n',
        "",
      ],
    ],
  },
  {
    without: "denying PowerShell",
    test: "commands.test.ts",
    fails: ["the PowerShell tool is denied at every level"],
    edits: [["sessions/guard.ts", 'windows ? ["PowerShell"] : []', "[]"]],
  },
  {
    without: "keeping the system's folders out of what a word allows",
    test: "commands.test.ts",
    fails: [
      "the system's own folders are not read on a word in the chat",
      "no word in the chat lets one of them run",
    ],
    edits: [SYSTEM_READ],
  },
  {
    without: "leaving out the working folder where Windows looks for a program first",
    test: "commands.test.ts",
    fails: ["a git.exe the repository brings never runs"],
    edits: [
      [
        "windows/programs.ts",
        "return onPath(file, env).find((path) => isFile(path) && onlyOurs(path));",
        "return [`$" + "{process.cwd()}\\\\$" + "{file}`, ...onPath(file, env)].find(isFile);",
      ],
    ],
  },
  {
    without: "taking the git that looks for a project's filters by its full path",
    test: "commands.test.ts",
    fails: ["nor when the project's filters are looked for, to turn them off"],
    edits: [
      [
        "sessions/git-programs.ts",
        'ran = Bun.spawnSync([program, ...QUIET, "config"',
        'ran = Bun.spawnSync(["git", ...QUIET, "config"',
      ],
    ],
  },
  {
    without: "turning a project's filters off",
    test: TRUST,
    fails: ["nor is the project's filter run, whatever its name: crypt"],
    edits: [
      [
        "sessions/git-programs.ts",
        'for (const part of ["clean", "smudge", "process"]) set.push([`filter.$' +
          "{name}.$" +
          '{part}`, ""]);',
        "",
      ],
    ],
  },
  {
    without: "having git refuse a file whose filter is off",
    test: TRUST,
    fails: ["nor is the project's filter run, whatever its name: crypt"],
    edits: [
      ["sessions/git-programs.ts", "set.push([`filter.$" + '{name}.required`, "true"]);', ""],
    ],
  },
  {
    without: "the second name Git for Windows runs a repository's program by",
    test: "commands.test.ts",
    fails: ["by its name with .exe too"],
    edits: [
      ["sessions/git-programs.ts", "windows ? [path, `$" + "{path}.exe`] : [path]", "[path]"],
    ],
  },
  {
    without: "asking about a path Git Bash rewrites for git",
    test: "commands.test.ts",
    fails: ["git is asked about with a path only Git Bash would turn into a drive's"],
    edits: [
      [
        "sessions/guard.ts",
        String.raw`if (windows && all.some((arg) => /(?:^|=)\//.test(arg))) return undefined;`,
        "",
      ],
    ],
  },
  {
    without: "looking whether Git for Windows is whole",
    test: "git-bash.test.ts",
    fails: ["without it there is none, whatever bash there is besides"],
    edits: [
      [
        "windows/programs.ts",
        "return statSync(path).isFile();\n  } catch {\n    return false;",
        "return statSync(path).isFile();\n  } catch {\n    return true;",
      ],
    ],
  },
  {
    without: "the environment a CLI gets on Windows",
    test: "git-bash.test.ts",
    fails: ["a CLI gets that Bash and no PowerShell, whatever the environment said"],
    edits: [["turns.ts", "windows ? windowsEnv(out) : out", "out"]],
  },
  {
    without: "taking a program by its full path alone",
    test: "git-bash.test.ts",
    fails: ["a program is never taken from the folder it runs in"],
    edits: [["windows/programs.ts", "if (!windows) return name;", "if (name) return name;"]],
  },
  {
    without: "naming by its full path each program the node starts",
    test: "git-bash.test.ts",
    fails: ["nothing the node starts is taken from the project it is started in"],
    edits: [
      [
        "windows/programs.ts",
        '  const [name = "", ...args] = cmd;\n  const program = programPath(name, env);\n',
        '  const [name = "", ...args] = cmd;\n  if (name) return [name, ...args];\n  const program = programPath(name, env);\n',
      ],
    ],
  },
  {
    without: "asking who may change a program",
    test: "git-bash.test.ts",
    fails: ["a program in a folder another account writes in is not run"],
    edits: [ANY_ACCOUNT],
  },
  {
    without: "asking who may change Claude Code",
    test: "claude.test.ts",
    fails: ["one in a folder another account writes in is not run"],
    edits: [ANY_ACCOUNT],
  },
  {
    without: "blocking the call when its check does not end well",
    test: "git-bash.test.ts",
    fails: ["a guard that is not there, fails or hangs blocks the call"],
    edits: [
      [
        "git-bash.ts",
        "on ? `/usr/bin/timeout -k 5 $" + "{seconds} $" + "{command} || exit 2` : command;",
        "command;",
      ],
    ],
  },
  {
    without: "refusing a session with no Git for Windows",
    test: "refuses.test.ts",
    fails: ["without Git for Windows none opens, and the operator is told what is missing"],
    edits: [["sessions/sessions.ts", 'if (bash && "missing" in bash) return', "if (false) return"]],
  },
  {
    without: "a list of who may use a file that names this account alone",
    test: "acl.test.ts",
    fails: ["another account of the computer reads none of the node's files"],
    edits: [
      [
        "windows/acl.ts",
        "(A;$" + "{on};FA;;;SY)`;",
        "(A;$" + "{on};FA;;;SY)(A;$" + "{on};FR;;;BU)`;",
      ],
    ],
  },
  {
    without: "closing a home others could read",
    test: "acl.test.ts",
    fails: ["a home others could read is closed, with what is in it"],
    edits: [["files.ts", "if (others.any) lockDown(real, true);", ""]],
  },
  {
    without: "refusing a home others could change",
    test: "acl.test.ts",
    fails: ["a home others could change is refused with what they put in it"],
    edits: [["files.ts", "  if (others.change)\n", "  if (false)\n"]],
  },
  {
    without: "looking at the folders on the way",
    test: "acl.test.ts",
    fails: [
      "a link where another account could have made it is not followed",
      "nothing private is kept where others may change the way to it",
    ],
    edits: [
      [
        "files.ts",
        "if (may.own || may.replace || (may.fill && (folder === last || linked.has(folder))))",
        "if (false)",
      ],
    ],
  },
  {
    without: "asking who may use a secret before it is read",
    test: "acl.test.ts",
    fails: ["a secret others could read is closed and told; one they can change is refused"],
    edits: [["files.ts", "if (windows) await closeToOthers(path, exposed);", ""]],
  },
  {
    without: "asking who may change a profile",
    test: "acl.test.ts",
    fails: ["a profile others may change is refused"],
    edits: [["files.ts", "if (others?.own || others?.change)", "if (false)"]],
  },
  {
    without: "reading what Windows marks a folder as",
    test: "hidden.test.ts",
    fails: [
      "hidden is hidden",
      "hidden/app is hidden",
      "system/app is hidden",
      "kept/app is hidden",
    ],
    edits: [["windows/hidden.ts", "if (attributes & (HIDDEN | SYSTEM)) return true;", ""]],
  },
  {
    without: "reading where a repository's files lead before git does",
    test: PLACES,
    fails: ["no session opens there, and the operator is told why", "no git runs there"],
    edits: [["git-places.ts", "  windows ? leadsAway(folder, up) : undefined;", "  undefined;"]],
  },
  {
    without: "reading where those inside a repository lead",
    test: PLACES,
    fails: [
      "nor does one open with such a place inside, in a folder nobody trusts",
      "the changes of one with such a place inside are not counted",
    ],
    edits: [["git-places.ts", '  windows ? leadsAwayInside(root) : "clear";', '  "clear";']],
  },
  {
    without: "asking where the main checkout a project names is",
    test: PLACES,
    fails: ["nor taken for the project's main checkout, nor written down"],
    edits: [["claude/project-account.ts", "full && windows ? tryCanonical(full) : full", "full"]],
  },
  {
    without: "leaving alone a place written down before",
    test: PLACES,
    fails: ["nor when it was written down before"],
    edits: [
      [
        "claude/trust.ts",
        String.raw`windows && !/^[A-Za-z]:[\\/]/.test(path) ? undefined : identity(path)`,
        "identity(path)",
      ],
    ],
  },
  {
    without: "refusing filters that are not told whole",
    test: PLACES,
    fails: ["filters that git does not tell whole open no session"],
    edits: [
      [
        "sessions/git-programs.ts",
        "  if (!ran.success || !ran.stdout || ran.stdout.length >= max) throw new ConfigNotRead(root);\n",
        "  if (!ran.stdout) return [];\n",
      ],
    ],
  },
  {
    without: "closing scoop's folder",
    test: PLACES,
    fails: ["scoop's folder never opens by itself on Windows"],
    edits: [["allowlist.ts", '  if (platform === "win32") system.push("scoop");\n', ""]],
  },
];

const sourceOf = (file: string) => join(ROOT, "packages/core/src", file);
const testOf = (file: string) => (file.includes("/") ? file : `${HERE}/${file}`);
const literal = (text: string) => text.replace(/[.*+?^$()[\]{}|\\]/g, "\\$&");

/** Every file a case changes, as it was and as it is without its protection. */
function changed({ edits }: Case): Map<string, { was: string; now: string }> {
  const files = new Map<string, { was: string; now: string }>();
  for (const [file, from, to] of edits) {
    const path = sourceOf(file);
    // A checkout on Windows may end its lines in two characters.
    const was = files.get(path)?.was ?? readFileSync(path, "utf8");
    const text = files.get(path)?.now ?? was.replaceAll("\r\n", "\n");
    if (text.split(from).length !== 2) throw new Error(`${file} has not once: ${from}`);
    files.set(path, { was, now: text.replace(from, () => to) });
  }
  return files;
}

/** Why a case shows nothing, or undefined when its tests fail as they must. */
function shown(one: Case): string | undefined {
  const files = changed(one);
  try {
    for (const [path, { now }] of files) writeFileSync(path, now);
    const ran = Bun.spawnSync(
      [process.execPath, "test", testOf(one.test), "-t", one.fails.map(literal).join("|")],
      { cwd: ROOT, env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    const told = said.split("\n").filter((line) => line.startsWith("(fail)"));
    const passed = one.fails.filter((name) => !told.some((line) => line.includes(name)));
    if (passed.length) return `did not fail: ${passed.join("; ")}\n${said}`;
    if (/\b(?:ReferenceError|SyntaxError|Cannot find module)\b/.test(said))
      return `failed for another reason\n${said}`;
    if (!one.everyWay) return undefined;
    const held = Object.keys(ways({ root: "", work: "C:/w", other: "C:/o", drop: () => {} }));
    const left = held.filter((way) => !said.includes(`"${way}"`));
    return left.length ? `still refused: ${left.join("; ")}\n${said}` : undefined;
  } finally {
    for (const [path, { was }] of files) writeFileSync(path, was);
  }
}

if (import.meta.main) {
  // Every one is looked up first: one that is gone says so before anything runs.
  for (const one of CASES) changed(one);
  const tests = readdirSync(join(ROOT, HERE)).filter((name) => name.endsWith(".test.ts"));
  const bare = [...tests, PROTOCOL].flatMap((file) =>
    [...readFileSync(join(ROOT, testOf(file)), "utf8").matchAll(/"abuse case: (.+)",/g)]
      .map(([, name = ""]) => name)
      .filter(
        (name) => !CASES.some((c) => c.test === file && c.fails.some((f) => name.includes(f))),
      )
      .map((name) => `${file}: ${name}`),
  );
  if (process.argv.includes("--list")) {
    console.log(`${CASES.length} cases; with none: ${bare.join("; ") || "no test"}`);
    process.exit(bare.length ? 1 : 0);
  }
  if (!process.env.CI) throw new Error("It changes the checkout it runs in: only in the CI.");
  let bad = bare.length;
  for (const name of bare) console.log(`NO CASE  ${name}`);
  for (const one of CASES) {
    const why = shown(one);
    if (why) bad++;
    console.log(why ? `NOT SHOWN  without ${one.without}: ${why}` : `fails without ${one.without}`);
  }
  console.log(`${CASES.length} protections taken out, ${bad} not shown`);
  process.exit(bad ? 1 : 0);
}
