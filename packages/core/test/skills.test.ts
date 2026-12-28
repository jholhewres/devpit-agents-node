import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AllowList } from "../src/allowlist.ts";
import { ProfileSkills } from "../src/claude/skills.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let profile: string;
let skills: ProfileSkills;
const put = async (path: string, text: string) => {
  await mkdir(dirname(join(profile, path)), { recursive: true });
  await writeFile(join(profile, path), text);
};
const head = (description: string, more = "") =>
  `---\nname: other\ndescription: ${description}\n${more}---\n`;
const names = async () => (await skills.list()).map(({ name }) => name);

beforeEach(async () => {
  home = await tempHome("dpn-skills-");
  profile = join(home.home, "profile");
  skills = new ProfileSkills(profile);
  await put("skills/deploy/SKILL.md", `${head("How we deploy")}Run !\`touch /x\` on Tuesdays.`);
});
afterEach(() => home.cleanup());

describe("the skills of a profile", () => {
  test("are listed by their folder's name, and read as text", async () => {
    await put("skills/deploy/ref/steps.md", "1. Tag");
    await put("skills/deploy/.env", "KEY=1");
    expect(await skills.list()).toEqual([{ name: "deploy", description: "How we deploy" }]);
    expect(await skills.read("deploy")).toEqual({
      ok: true,
      text: "Run !`touch /x` on Tuesdays.",
      files: ["ref/steps.md"],
    });
    expect(await skills.read("deploy", "ref/steps.md")).toMatchObject({ text: "1. Tag" });
  });

  test("come with those of the plugins turned on in it, not of others", async () => {
    const at = (name: string) => join(profile, "plugins", "cache", name);
    for (const name of ["on", "off", "repo"])
      await put(`plugins/cache/${name}/skills/plan/SKILL.md`, head(name));
    await put("../away/skills/plan/SKILL.md", head("away"));
    const installed = {
      "on@m": [{ scope: "user", installPath: at("on") }],
      "off@m": [{ scope: "user", installPath: at("off") }],
      "repo@m": [{ scope: "project", installPath: at("repo") }],
      "away@m": [{ scope: "user", installPath: join(home.home, "away") }],
    };
    await put("plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: installed }));
    const enabledPlugins = { "on@m": true, "off@m": false, "repo@m": true, "away@m": true };
    await put("settings.json", JSON.stringify({ enabledPlugins }));
    expect(await names()).toEqual(["deploy", "on:plan"]);
  });

  test("one kept for the person, or whose head cannot be read, is not an agent's", async () => {
    await put("skills/mine/SKILL.md", head("x", "disable-model-invocation: true\n"));
    await put("skills/broken/SKILL.md", "---\n: [\n---\ntext");
    expect(await names()).toEqual(["deploy"]);
    expect(await skills.read("mine")).toMatchObject({ ok: false });
  });

  test("abuse case: no name, file or link leads out of the skill's folder", async () => {
    await put("secret.md", "SECRET");
    await put("skills/deploy/ok.md", "ok");
    await put("skills/.hidden/SKILL.md", head("hidden"));
    await symlink(join(profile, "secret.md"), join(profile, "skills/deploy/link.md"));
    await symlink(profile, join(profile, "skills/deploy/up"));
    await put("elsewhere/SKILL.md", `${head("x")}SECRET`);
    await symlink(join(profile, "elsewhere"), join(profile, "skills/linked"));
    await mkdir(join(profile, "skills/main"));
    await symlink(join(profile, "secret.md"), join(profile, "skills/main/SKILL.md"));
    expect(await skills.list()).toEqual([
      { name: "deploy", description: "How we deploy" },
      { name: "linked", description: "", link: true, out: "It is a link to another folder." },
    ]);
    const files = ["../../secret.md", "link.md", "up/secret.md", join(profile, "secret.md"), ""];
    for (const file of [...files, ".", "..", "nul\0"])
      expect(await skills.read("deploy", file)).toMatchObject({ ok: false });
    for (const name of ["..", "../elsewhere", "linked", "main", ".hidden", "deploy/../deploy", ""])
      expect(await skills.read(name)).toMatchObject({ ok: false });
    expect(await skills.read("deploy")).toMatchObject({ files: ["ok.md"] });
  });

  test("abuse case: a huge file, one that is no text and one that never ends are not read", async () => {
    await put("skills/huge/SKILL.md", "x".repeat(128 * 1024 + 1));
    await put("skills/deploy/bin", "a\0b");
    Bun.spawnSync(["mkfifo", join(profile, "skills/deploy/pipe")]);
    expect((await skills.list()).filter(({ out }) => out)).toEqual([
      { name: "huge", description: "", out: "The file is over 128 KB." },
    ]);
    for (const file of ["bin", "pipe"])
      expect(await skills.read("deploy", file)).toMatchObject({ ok: false });
  });

  test.skipIf(!process.getuid)(
    "abuse case: what another account could change is not read, wherever on the way it is",
    async () => {
      const why = "Other accounts can change the file.";
      await put("skills/open/SKILL.md", "x");
      await put("skills/deploy/ref/a.md", "x");
      const at = (path: string) => join(profile, path);
      for (const path of ["skills/open", "skills/open/SKILL.md", "skills", "."]) {
        const { mode } = await stat(at(path));
        await chmod(at(path), 0o777);
        const got = (await skills.list()).find(({ name }) => name === "open");
        expect([path, got?.out]).toEqual([path, why]);
        expect(await skills.read("open")).toEqual({ ok: false, reason: why });
        await chmod(at(path), mode & 0o777);
      }
      await chmod(at("skills/deploy/ref"), 0o777);
      expect(await skills.read("deploy", "ref/a.md")).toEqual({ ok: false, reason: why });
      expect(await skills.read("deploy")).toMatchObject({ ok: true });
    },
  );

  test("another profile has its own", async () => {
    const other = new ProfileSkills(join(home.home, "other"));
    expect(await other.list()).toEqual([]);
    expect(await other.read("deploy")).toMatchObject({ ok: false });
  });

  describe("that are links", () => {
    let list: AllowList;
    let linked: ProfileSkills;
    const at = (path: string) => join(home.home, path);
    const skillAt = async (path: string, description = "x") => {
      await mkdir(at(path), { recursive: true });
      await writeFile(at(`${path}/SKILL.md`), `${head(description)}Body`);
    };
    const link = async (to: string, name = "far") => {
      await rm(join(profile, "skills", name), { force: true });
      await symlink(to, join(profile, "skills", name));
    };
    const far = async () => (await linked.list()).find(({ name }) => name === "far");
    const refused = async (why: string) => {
      expect(await far()).toEqual({ name: "far", description: "", link: true, out: why });
      expect(await linked.read("far")).toEqual({ ok: false, reason: why });
    };

    beforeEach(async () => {
      await mkdir(at(".node"), { mode: 0o700 });
      list = new AllowList(at(".node/allowlist.json"), at(".node"), home.home, undefined, () => [
        profile,
        at("second"),
      ]);
      linked = new ProfileSkills(profile, (real) => list.refusesText(real));
      await skillAt(".agents/skills/far");
      await link(at(".agents/skills/far"));
    });

    test("are read where they lead, and said to be links", async () => {
      expect(await far()).toEqual({ name: "far", description: "x", link: true });
      expect(await linked.read("far")).toEqual({ ok: true, text: "Body", files: [] });
      expect(JSON.stringify(await linked.list())).not.toContain(".agents");
    });

    test("abuse case: where agents work, where logins are and what holds them are left out", async () => {
      await skillAt("code/app/skill");
      await link(at("code/app/skill"));
      await refused("Its folder is one where agents work.");
      await skillAt(".listed/skill");
      await link(at(".listed/skill"));
      expect(await far()).toMatchObject({ description: "x" });
      await list.add(at(".listed"));
      await refused("Its folder is one where agents work.");
      const logins = "Its folder keeps logins, or is of an account.";
      for (const [path, why] of [
        [".ssh", logins],
        [".aws/skill", logins],
        [".gnupg", logins],
        ["second", logins],
        ["second/skills/a", logins],
        [".claude-other/skills/a", logins],
        [".node", "Its folder holds more than a skill."],
        ["", "Its folder holds more than a skill."],
      ] as const) {
        await skillAt(path);
        await link(at(path));
        await refused(why);
      }
      await link("/");
      expect(await linked.read("far")).toMatchObject({ ok: false });
    });

    test("abuse case: one that changes, is gone or goes through others is told by where it leads now", async () => {
      await skillAt("code/skill");
      await link(at("code/skill"), "hop");
      await link(join(profile, "skills/hop"));
      await refused("Its folder is one where agents work.");
      await link(at(".agents/skills/far"));
      expect(await linked.read("far")).toMatchObject({ ok: true });
      await rm(at(".agents"), { recursive: true });
      await refused("The folder it links to is gone.");
      await link(join(profile, "skills/far"));
      await refused("The folder it links to is gone.");
    });

    test("abuse case: a link inside a linked folder, and one others may write, are not read", async () => {
      await writeFile(at("secret"), "SECRET");
      await symlink(at("secret"), at(".agents/skills/far/more.md"));
      expect(await linked.read("far", "more.md")).toMatchObject({ ok: false });
      await chmod(at(".agents/skills/far"), 0o777);
      await refused("Other accounts can change the folder it links to.");
    });

    test("abuse case: where the whole computer opens, one that agents can write to is not read", async () => {
      await list.setMode("free");
      expect(list.check(at(".agents/skills/far")).ok).toBe(true);
      await refused("Its folder is one where agents work.");
    });

    test("abuse case: hidden files and those of a folder others may write are not read", async () => {
      const far = at(".agents/skills/far");
      await mkdir(join(far, ".git"));
      await writeFile(join(far, ".git/config"), "SECRET");
      await writeFile(join(far, ".env"), "SECRET");
      await mkdir(join(far, "ref"));
      await writeFile(join(far, "ref/a.md"), "x");
      expect(await linked.read("far", "ref/a.md")).toMatchObject({ ok: true });
      await chmod(join(far, "ref"), 0o777);
      for (const file of [".env", ".git/config", "ref/../.env", "ref/a.md"])
        expect([file, (await linked.read("far", file)).ok]).toEqual([file, false]);
    });

    test.each(["true", '"true"', "yes", "on", "1"])(
      "one kept for the person by `%s` is left out",
      async (said) => {
        const text = `---\ndescription: x\ndisable-model-invocation: ${said}\n---\nBody`;
        await writeFile(at(".agents/skills/far/SKILL.md"), text);
        expect(await far()).toBeUndefined();
        expect((await linked.read("far")).ok).toBe(false);
      },
    );

    test("abuse case: a folder swapped for a link while it is read never gives what is there", async () => {
      await mkdir(at("away/ref"), { recursive: true });
      await writeFile(at("away/ref/a.md"), "SECRET");
      await mkdir(at(".agents/skills/far/real"));
      await writeFile(at(".agents/skills/far/real/a.md"), "mine");
      const swap = Bun.spawn(
        [
          "sh",
          "-c",
          "while :; do ln -sfn real ref; ln -sfn ../../../away/ref ref; rm ref; cp -r real ref; rm -r ref; done",
        ],
        { cwd: at(".agents/skills/far"), stderr: "ignore" },
      );
      try {
        const end = Date.now() + 1500;
        while (Date.now() < end) {
          const got = await linked.read("far", "ref/a.md");
          if (got.ok) expect(got.text).not.toContain("SECRET");
        }
      } finally {
        swap.kill();
        await swap.exited;
      }
    }, 10_000);
  });
});
