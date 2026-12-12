import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { maskSecrets } from "../src/mask.ts";
import { readShell } from "../src/shell.ts";
import { tempHome } from "./helpers.ts";

/** The programs a command runs, as it is read. */
const runs = (text: string) =>
  readShell(text)
    .runs.toSorted((a, b) => a[0] - b[0])
    .map(([from, to]) => text.slice(from, to))
    .filter((said) => /\w/.test(said));

describe("a command as a shell reads it", () => {
  test("its programs are told from their arguments, wherever they are", () => {
    for (const [text, programs] of [
      ["A=1 git push && npm test # not this", ["git", "npm"]],
      ["sudo -u me env B=2 ls -l", ["sudo", "me", "env", "ls"]],
      ["if a; then b; else c x; fi", ["if", "a", "then", "b", "else", "c", "fi"]],
      [`echo 'a; b' "c $(d e)"`, ["echo", "d"]],
      ["bash -c 'x y | z'", ["bash", "x", "z"]],
      ["cat > f <<E\na; b\nE\nc", ["cat", "c"]],
      ["sh <<'E'\na b\nE", ["sh", "a"]],
      ["git -c a.b=c commit", ["git"]],
    ] as const)
      expect(runs(text)).toEqual([...programs]);
  });

  test("a word ends where the shell ends it", () => {
    const text = `A=b"c d"'e;f'\\ g$(h i) j`;
    expect(text.slice(2, readShell(text).wordEnd(2))).toBe(`b"c d"'e;f'\\ g$(h i)`);
  });
});

/** Commands made up of secrets and of calls to `@`, every one of them valid. */
function madeUp(next: () => number): string {
  const pick = <T>(of: T[]): T => of[Math.floor(next() * of.length)] as T;
  const value = (deep: number): string =>
    pick([
      () => pick(["x", "ab,c", "'a b'", "a\\ b", "$x", `a"b"'c'`, "", "$'a\\'b'", "{a,b}"]),
      () => `"a $(${command(deep - 1)}) b"`,
      () => `$(${command(deep - 1)})`,
      () => `\`${simple(0)}\``,
    ])();
  const secret = (deep: number): string =>
    pick([
      () => `TOKEN=${value(deep)}`,
      () => `--token ${value(deep)}`,
      () => `https://me:${value(deep)}@h`,
      () => pick(["token", "bearer", "PASSWORD:", "curl -u", "docker login -p", "--secret"]),
    ])();
  const before = ["", "TOKEN= ", "X=token ", 'X="a"token ', "X=a:bearer ", "PASSWORD=a\\\n ", "! "];
  const simple = (deep: number): string => {
    const args = [secret, value, () => "@"].filter(() => next() < 0.5).map((arg) => arg(deep));
    return [pick(before) + pick(["@", "@", "echo"]), ...args].join(" ");
  };
  const command = (deep: number): string => {
    if (deep <= 0) return simple(0);
    const then = pick(["; ", " && ", "\n", " | ", "\n# it's a token\n"]);
    return pick([
      () => simple(deep) + then + command(deep - 1),
      () => `(${command(deep - 1)})`,
      () => `if ${command(deep - 1)}; then ${command(deep - 1)}; fi`,
      () => `case x in x) ${command(deep - 1)};; esac`,
      () => `: <<E\n${secret(deep)}\n$(${simple(0)})\nE\n${command(deep - 1)}`,
      () => `: <<'E'\n${secret(deep)} "\nE\n${command(deep - 1)}`,
      () => `eval '${simple(0).replaceAll("'", "")}'`,
      () => `echo "$(${command(deep - 1)})" ${secret(deep)}`,
    ])();
  };
  return command(3);
}

describe("held against a real shell", () => {
  let home: Awaited<ReturnType<typeof tempHome>>;
  beforeAll(async () => {
    home = await tempHome("dpn-shell-");
  });
  afterAll(() => home.cleanup());

  test("abuse case: nothing that bash runs is hidden, in hundreds of made up commands", async () => {
    let seed = 7;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    let ran = 0;
    const judge = async () => {
      let count = 0;
      const command = madeUp(next).replaceAll("@", () => `program${count++}x`);
      const masked = maskSecrets(command, { as: "command" });
      if (masked === command || count > 40) return;
      // Each says its own name, wherever its output goes. With no PATH nothing else can run.
      const named = Array.from({ length: count }, (_, i) => `program${i}x(){ echo ${i}, >&9; }`);
      const proc = Bun.spawn(
        ["/bin/bash", "--norc", "-c", `exec 9>&1\n${named.join("\n")}\neval "$1"`, "bash", command],
        {
          cwd: home.home,
          env: { PATH: "/nonexistent" },
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5000,
        },
      );
      const said = new Set((await new Response(proc.stdout).text()).match(/\d+(?=,)/g));
      ran += said.size;
      for (const i of said) if (!masked.includes(`program${i}x`)) expect(masked).toBe(command);
    };
    for (let i = 0; i < 60; i++) await Promise.all(Array.from({ length: 16 }, judge));
    expect(ran).toBeGreaterThan(300);
  }, 60_000);
});
