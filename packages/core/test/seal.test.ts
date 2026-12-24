import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec, shellQuote } from "../src/exec.ts";
import { sealedCommand } from "../src/sessions/guard.ts";
import { readableIn, rootsOf } from "../src/sessions/readable.ts";
import { canSeal, filterSteps } from "../src/sessions/seal.ts";
import { cliTempOf, prepareSeal, trySeal } from "../src/sessions/sealing.ts";

const daemon = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;
const command = [process.execPath, daemon, "sealed-shell"];
const seals = canSeal();

let base: string;
let folder: string;
let other: string;
let closed: string;
let dir: string;
let list: string;

beforeAll(async () => {
  // Not under the system's temporary folder, which a command might be let into by mistake.
  base = await realpath(await mkdtemp(join(homedir(), ".dpn-seal-")));
  [folder, other, closed, dir] = ["app", "other", "closed", "session"].map((name) =>
    join(base, name),
  ) as [string, string, string, string];
  for (const path of [join(folder, "sub"), join(other, "api"), join(other, "web"), closed, dir])
    await mkdir(path, { recursive: true, mode: 0o700 });
  await writeFile(join(folder, "a.txt"), "alpha 1\nbeta 2\n");
  await writeFile(join(folder, "sub", "b.txt"), "gamma 3\n");
  await writeFile(join(folder, ".env"), "KEY=hidden-value\n");
  await writeFile(join(other, "api", "r.txt"), "api-text\n");
  await writeFile(join(other, "web", "r.txt"), "web-text\n");
  await writeFile(join(closed, "c.txt"), "closed-text\n");
  await symlink(join(closed, "c.txt"), join(folder, "sub", "out"));
  await symlink(join(folder, ".env"), join(folder, "sub", "plain"));
  list = join(dir, "folders.json");
  await writeFile(list, JSON.stringify({ folders: [other] }));
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe("what a command may read", () => {
  test("a folder with a secret in it opens file by file, and one without opens whole", () => {
    const { open, whole } = readableIn([folder, other]);
    expect(whole).toBe(true);
    expect(open).toContain(other);
    expect(open).toContain(join(folder, "a.txt"));
    expect(open).not.toContain(folder);
    expect(open.some((path) => path.endsWith(".env"))).toBe(false);
  });

  test("what is not looked through in time stays closed", () => {
    expect(readableIn([other], { names: 0, end: Date.now() + 1000 })).toMatchObject({
      open: [],
      whole: false,
    });
  });

  test("the folders a line is about come first, and never one that is not open", () => {
    const roots = rootsOf(`for r in api web; do cat ${other}/$r/r.txt ${closed}/c.txt; done`, {
      cwd: folder,
      folder,
      allowed: [folder, other],
      home: base,
    });
    expect(roots.slice(0, 2).sort()).toEqual([join(other, "api"), join(other, "web")]);
    expect(roots.some((root) => root.startsWith(closed))).toBe(false);
  });
});

test("the filter of each processor is whole: every jump stays in it, and it ends by returning", () => {
  for (const arch of ["x64", "arm64"] as const) {
    const steps = filterSteps(arch);
    expect(steps.length).toBeLessThan(4096);
    for (const [i, [code, jt, jf]] of steps.entries())
      if ((code & 7) === 5) expect(i + 1 + Math.max(jt, jf)).toBeLessThan(steps.length);
    expect(steps.at(-1)?.[0]).toBe(6);
  }
});

test("with no way to close a command in, nothing says that there is", async () => {
  expect(await prepareSeal({ dir, folder }, undefined, process.env)).toBeUndefined();
  expect(await trySeal(dir, ["/bin/true"], process.env)).toBe(false);
  // A shell that runs the command as any other would.
  expect(await trySeal(dir, ["/bin/bash", "-c", 'shift; exec bash "$@"', "x"], process.env)).toBe(
    false,
  );
});

describe.if(seals)("a command that is closed in", () => {
  let shell: string;
  let nonce: string;
  const env = { ...process.env, SOME_TOKEN: "node-secret" } as Record<string, string>;
  const run = (line: string, cwd = folder) =>
    exec([shell, "-c", line], { cwd, env, timeoutMs: 30_000 });

  beforeAll(async () => {
    const made = await prepareSeal({ dir, folder, folders: list }, command, env);
    if (!made) throw new Error("this computer should close it in");
    ({ shell, nonce } = made);
  });

  test("reads with loops, variables, awk and several folders", async () => {
    const ran = await run(
      `for r in api web; do cat ${other}/$r/r.txt; done; n=$(awk '{s+=$2} END {print s}' a.txt); echo "sum $n"; cat <(echo inner) sub/*.txt | sort | head -5`,
    );
    expect(ran.stdout).toBe("api-text\nweb-text\nsum 3\ngamma 3\ninner\n");
    expect(ran.code).toBe(0);
  });

  test.if(existsSync("/etc/ssl/openssl.cnf") && existsSync("/usr/bin/node"))(
    "starts the system's Node, which reads OpenSSL's settings, and nothing beside them",
    async () => {
      expect(await run("/usr/bin/node -p 1+1")).toMatchObject({ stdout: "2\n", code: 0 });
      expect((await run("ls /etc/ssl")).code).not.toBe(0);
    },
  );

  test("reads an open folder that is named only by a variable, and by parts from a closed one", async () => {
    for (const line of [
      `cd ${base} 2>/dev/null; for r in other; do cat ${base}/$r/api/r.txt; done`,
      `x=$(printf '%s' ${base}/oth); cat "$x"er/api/r.txt`,
    ])
      expect(await run(line)).toMatchObject({ stdout: "api-text\n", stderr: "" });
  });

  test("says nothing of the folders Claude Code's own words name", async () => {
    const line = sealedCommand({ shell, nonce })("cat a.txt");
    const ran = await run(`export X=${closed}/c.txt; eval ${shellQuote(line)}`);
    expect(ran.stdout).toBe("alpha 1\nbeta 2\n");
    expect(ran.stderr).toBe("");
  });

  test("writes in its own temporary folder, and leaves no link there", async () => {
    const ran = await run(
      'echo x > "$TMPDIR/t" && cat "$TMPDIR/t"; ln -s /etc/passwd "$TMPDIR/l"; ls -A "$TMPDIR"',
    );
    expect(ran.stdout.split("\n")).toContain("x");
    expect(ran.stdout.split("\n")).toContain("t");
    expect(ran.stdout.split("\n")).not.toContain("l");
  });

  test("abuse case: no secret, closed folder, link out or variable of the node is read", async () => {
    const ran = await run(
      [
        "cat .env",
        "cat sub/plain",
        "cat sub/out",
        `cat ${closed}/c.txt`,
        `cat ${dir}/seal/seal.json`,
        "env",
        "tr '\\0' '\\n' < /proc/$PPID/environ",
        "cat ~/.ssh/*",
        "grep -rh . .",
      ].join("; "),
    );
    for (const text of ["hidden-value", "closed-text", "node-secret", '"nonce"'])
      expect(ran.stdout).not.toContain(text);
    expect(ran.stdout).toContain("alpha 1");
  });

  test("abuse case: what a link of a secret's name leads to stays closed, also when only its own folder is named", async () => {
    await mkdir(join(other, "conf"));
    await writeFile(join(other, "conf", "prod.txt"), "linked-secret");
    await writeFile(join(other, "conf", "plain.txt"), "plain-text");
    await symlink(join("conf", "prod.txt"), join(other, ".env.local"));
    try {
      for (const line of [
        `cat ${other}/conf/prod.txt ${other}/conf/plain.txt`,
        `cd ${other}/conf && cat prod.txt plain.txt`,
      ])
        expect((await run(line)).stdout).toBe("plain-text");
    } finally {
      await rm(join(other, "conf"), { recursive: true });
      await rm(join(other, ".env.local"));
    }
  });

  test("abuse case: git's settings with a login stay closed in a bare repository too", async () => {
    await mkdir(join(other, "m.git"));
    await writeFile(join(other, "m.git", "config"), "url = https://u:login-value@example.com/x");
    try {
      expect((await run(`cat ${other}/m.git/config`)).stdout).toBe("");
    } finally {
      await rm(join(other, "m.git"), { recursive: true });
    }
  });

  test("abuse case: an open folder that became a link opens nothing", async () => {
    const [moved, kept] = [join(base, "moved"), await readFile(list, "utf8")];
    await symlink(closed, moved);
    await writeFile(list, JSON.stringify({ folders: [moved] }));
    try {
      expect((await run(`cat ${moved}/c.txt`)).stdout).toBe("");
    } finally {
      await writeFile(list, kept);
      await rm(moved);
    }
  });

  test("abuse case: a program let to the network still watches no folder", () => {
    for (const [arch, watch] of [
      ["x64", 254],
      ["arm64", 27],
    ] as const) {
      const steps = filterSteps(arch, { network: true });
      const at = steps.findIndex(([code, , , nr]) => code === 0x15 && nr === watch);
      expect(steps[at + 1]).toEqual([0x06, 0, 0, 0x00050000 | 28]);
    }
  });

  test.if(Bun.which("python3", { PATH: "/usr/bin:/bin" }) !== null)(
    "abuse case: no namespace, lease, lock or watch is had, and threads still are",
    async () => {
      const program = [
        "import ctypes, fcntl, os, threading",
        "c = ctypes.CDLL(None, use_errno=True)",
        "f = os.open('a.txt', os.O_RDONLY)",
        "def tried(name, do):",
        "    try: do(); print('had', name)",
        "    except OSError: pass",
        "tried('lease', lambda: fcntl.fcntl(f, 1024, 0))",
        "tried('lock', lambda: fcntl.flock(f, 2))",
        "print('watch') if c.inotify_init() >= 0 else None",
        "nr = 56 if os.uname().machine == 'x86_64' else 220",
        "p = c.syscall(nr, 0x10000000 | 17, 0, 0, 0, 0)",
        "os._exit(0) if p == 0 else print('namespace') if p > 0 else None",
        "t = threading.Thread(target=lambda: print('thread')); t.start(); t.join()",
      ].join("\n");
      const ran = await run(`python3 -c ${shellQuote(program)}`);
      expect(ran.stdout).toBe("thread\n");
    },
  );

  test("abuse case: nothing outside its own folder is written, changed or removed", async () => {
    const before = (await readdir(folder)).sort();
    const ran = await run(
      [
        "echo x > new",
        "echo x >> a.txt",
        "rm -f a.txt",
        "mv a.txt b.txt",
        "mkdir d",
        "touch -d 2001-01-01 a.txt",
        "chmod 777 a.txt",
        "ln a.txt hard",
        "mv sub/b.txt $TMPDIR/",
        `echo x > ${cliTempOf(dir)}/x`,
        `echo x > ${other}/x`,
        "echo x > /tmp/dpn-seal-x",
        "echo x > /dev/shm/dpn-seal-x",
        "git init -q .",
      ].join("; "),
    );
    expect(ran.stdout).toBe("");
    expect((await readdir(folder)).sort()).toEqual(before);
    expect(await Bun.file(join(folder, "a.txt")).text()).toBe("alpha 1\nbeta 2\n");
    for (const path of [join(cliTempOf(dir), "x"), join(other, "x"), "/tmp/dpn-seal-x"])
      expect(existsSync(path)).toBe(false);
  });

  test("abuse case: no network, socket or other process is reached", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("out") });
    const socket = join(base, "s.sock");
    const local = Bun.serve({ unix: socket, fetch: () => new Response("out") });
    try {
      const ran = await run(
        [
          `(exec 3<>/dev/tcp/127.0.0.1/${server.port}) && echo reached`,
          `curl -s -m 2 http://127.0.0.1:${server.port}/`,
          `curl -s -m 2 --unix-socket ${socket} http://x/`,
          `kill -0 ${process.pid} && echo reached`,
          `sh -c 'kill -0 ${process.pid}' && echo reached`,
          "echo end",
        ].join("; "),
      );
      expect(ran.stdout).toBe("end\n");
    } finally {
      server.stop(true);
      local.stop(true);
    }
  });

  test("says which folder was closed, also to a command that hides what it was refused", async () => {
    const ran = await run(`cat ${closed}/c.txt 2>/dev/null; some-tool-of-mine; echo end`);
    expect(ran.stdout).toBe("end\n");
    expect(ran.stderr).toContain(`${closed}/c.txt is there, but closed to this read-only session`);
    expect(ran.stderr).toContain("some-tool-of-mine is not among this computer's system programs");
  });

  test("a folder opened later is read by the next command", async () => {
    await writeFile(list, JSON.stringify({ folders: [other, closed] }));
    expect((await run(`cat ${closed}/c.txt`)).stdout).toBe("closed-text\n");
    await writeFile(list, JSON.stringify({ folders: [other] }));
    expect((await run(`cat ${closed}/c.txt`)).stdout).toBe("");
  });

  test("abuse case: in another shell the command goes to the closed one first, and runs once", async () => {
    const line = sealedCommand({ shell, nonce })(
      `echo it\\'s "$(cat a.txt | wc -l)"; echo x > new; cat .env`,
    );
    const ran = await exec(["/bin/bash", "-c", line], { cwd: folder, env });
    expect(ran.stdout).toBe("it's 2\n");
    expect(existsSync(join(folder, "new"))).toBe(false);
    // The closed shell runs it as it is.
    expect((await run(line)).stdout).toBe("it's 2\n");
    const gone = sealedCommand({ shell: join(dir, "nowhere"), nonce })("echo ran");
    expect((await exec(["/bin/bash", "-c", gone], { cwd: folder, env })).stdout).toBe("");
  });

  test("this computer is found to close commands in by doing it, and nothing is left of that", async () => {
    const under = join(base, "try");
    await mkdir(under, { mode: 0o700 });
    expect(await trySeal(under, command, env)).toBe(true);
    expect(await readdir(under)).toEqual([]);
  });
});
