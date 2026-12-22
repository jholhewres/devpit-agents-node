import { randomBytes } from "node:crypto";
import { existsSync, readlinkSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { canonical, tryCanonical, within } from "../canonical.ts";
import type { ClaudeLogin } from "../claude/profiles.ts";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { privateDir, readJson, writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import { bubblewrap, SYSTEM, TooBroad, toolFolders, whichFolder } from "./bubblewrap.ts";
import { checkProfiles, loginCommandEnv, type PersonPlace, teamLogin } from "./login.ts";
import { type Attempts, withSockets, writeRefusals } from "./probe.ts";
import { abstractListeners, canScope } from "./scope.ts";

/** Why this computer does not keep people apart, and what its owner can do about it. */
export type NotApart = {
  code:
    | "off"
    | "unsupported_system"
    | "barrier_missing"
    | "barrier_blocked"
    | "barrier_leaks"
    | "login_missing";
  message: string;
  fix?: string;
};

/** Work for a person that was refused: it never runs without the barrier. */
export class PeopleError extends Error {
  constructor(
    readonly code:
      | "people_not_apart"
      | "conversation_of_another"
      | "person_leaving"
      | "folder_too_broad",
    message: string,
  ) {
    super(message);
  }
}

/** The work of one person, as it is run. */
export type PersonWork = {
  place: PersonPlace;
  login: ClaudeLogin;
  /** Where its processes start on this side: a folder no person can change. */
  dir: string;
  /** `cmd` as it runs behind the barrier, in `cwd`, seeing also these. */
  wrap(cmd: string[], cwd: string, also?: { write?: string[]; read?: string[] }): string[];
};

export type PeopleOptions = {
  /** Holds one folder per person, the login and the socket they reach the node by. */
  dir: string;
  /** The node's home, which no person sees. */
  home: string;
  env?: Record<string, string | undefined>;
  claudeBin: () => string | undefined;
  /** This program, whole: how the node runs its own commands inside. */
  self: string[];
  /** What else its program needs to be seen, as its sources when it was not built. */
  read?: string[];
  exec?: Exec;
  logger?: Logger;
  bwrap?: () => string | undefined;
};

const nameOf = (personId: string) =>
  new Bun.CryptoHasher("sha256").update(personId).digest("hex").slice(0, 32);
const LEFT = ".left-";

const writable = (place: PersonPlace) => [
  place.home,
  place.config,
  place.cache,
  place.tmp,
  place.agents,
];

/** Whether `config` keeps the conversation `id`. */
async function holds(config: string, id: string): Promise<boolean> {
  const projects = join(config, "projects");
  if (!existsSync(projects)) return false;
  for await (const _ of new Bun.Glob(`*/${id}.jsonl`).scan({ cwd: projects })) return true;
  return false;
}

/**
 * Deletes a person's folder, also the parts they closed to their own account, and
 * those nested past any path's length: the system's programs go folder by folder.
 * Neither follows a link in it.
 */
async function remove(dir: string): Promise<void> {
  if (
    await rm(dir, { recursive: true, force: true }).then(
      () => true,
      () => false,
    )
  )
    return;
  const options = { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeoutMs: 5 * 60_000 };
  await defaultExec(["chmod", "-R", "u+rwx", "--", dir], options);
  const { code } = await defaultExec(["rm", "-rf", "--", dir], options);
  if (code !== 0) throw new Error("a person's folder could not be deleted whole");
}
const isWsl = () => /microsoft/i.test(release());

/**
 * Keeps the people of a team's computer apart (ADR-0015). Each has a folder of
 * their own, and what runs for one sees no other's.
 */
export class People {
  private readonly env: Record<string, string | undefined>;
  private readonly run: Exec;
  private readonly log: Logger;
  private problem: NotApart | undefined = { code: "off", message: "Not looked at yet." };
  /** Who is being deleted: nothing starts for them meanwhile. */
  private readonly leaving = new Map<string, Promise<void>>();
  /** Its bubblewrap takes `--disable-userns`. */
  private closed = true;
  private git: Record<string, string> = {};

  constructor(private readonly options: PeopleOptions) {
    this.env = options.env ?? process.env;
    this.run = options.exec ?? defaultExec;
    this.log = options.logger ?? silentLogger;
  }

  /** Whether work for a person may run here, as last looked at. */
  get apart(): boolean {
    return this.problem === undefined;
  }
  get why(): NotApart | undefined {
    return this.problem;
  }
  private get file() {
    return join(this.options.dir, "team.json");
  }
  private get loginDir() {
    return join(this.options.dir, "login");
  }
  private get refusals() {
    return join(this.options.dir, "bin");
  }
  /** Holds the one socket people's sessions reach the node by, and nothing else. */
  get channelPath(): string {
    return join(this.options.dir, "channel", "node.sock");
  }

  /** Whether this computer's owner gave it to a team. */
  async given(): Promise<boolean> {
    return Object((await readJson(this.file).catch(() => undefined)) ?? {}).team === true;
  }
  async give(team: boolean): Promise<void> {
    await privateDir(this.options.dir);
    await writePrivateFile(this.file, `${JSON.stringify({ team })}\n`);
  }

  /** How the official login command is run for the team's login. */
  loginEnv(): Promise<Record<string, string | undefined>> {
    return loginCommandEnv(this.loginDir, join(this.options.dir, "login-config"), this.env);
  }

  /**
   * Looks whether people are kept apart here, by trying to cross the barrier.
   * Anything that is not sure counts as no.
   */
  async look(): Promise<NotApart | undefined> {
    try {
      this.problem = (await this.given())
        ? await this.tryIt()
        : {
            code: "off",
            message: "This computer was not given to a team.",
            fix: "devpit-node team enable",
          };
    } catch (error) {
      this.log.error("could not look whether people are kept apart", {
        error: (error as Error).message,
      });
      this.problem = {
        code: "barrier_blocked",
        message: "Could not check that people are kept apart on this computer.",
      };
    }
    return this.problem;
  }

  /** The barrier alone, without the login: what `team enable` checks first. */
  async barrier(): Promise<NotApart | undefined> {
    if (process.platform !== "linux")
      return {
        code: "unsupported_system",
        message:
          process.platform === "darwin"
            ? "A team cannot use a Mac yet: it is not proven that its people would be kept apart."
            : "A team cannot use Windows directly: nothing there keeps its people apart. Install the node inside WSL 2.",
      };
    if (!this.bwrap())
      return {
        code: "barrier_missing",
        message: "bubblewrap, which keeps the people of a team apart, is not installed.",
        fix: "install bubblewrap",
      };
    const exposed = this.exposed();
    if (exposed) return exposed;
    const shown = this.hidden().find((path) => SYSTEM.some((root) => within(path, root)));
    if (shown)
      return {
        code: "unsupported_system",
        message: `${shown} is inside a folder that every program here may read, so it cannot be kept from a team.`,
      };
    const help = await this.run([this.bwrap() ?? "bwrap", "--help"], {
      env: this.env,
      timeoutMs: 5000,
    }).catch(() => undefined);
    // An older one, as in Ubuntu 22.04, has no such option and would not start with it.
    this.closed = !help || help.code !== 0 || help.stdout.includes("--disable-userns");
    const first = await this.workOf(`probe-${randomBytes(8).toString("hex")}`);
    const second = await this.workOf(`probe-${randomBytes(8).toString("hex")}`);
    try {
      const own = join(first.place.home, "own");
      const theirs = join(second.place.home, "theirs");
      await writePrivateFile(own, "own");
      await writePrivateFile(theirs, "theirs");
      return await withSockets(this.options.dir, canScope(), async (sockets) => {
        const attempts: Attempts = {
          own,
          files: [theirs, this.file],
          folders: [second.place.dir, join(this.options.home, "credentials.json")],
          link: join(first.place.home, "link"),
          sockets: [...sockets, "/var/run/docker.sock", ...this.userSockets()],
          pids: readlinkSync("/proc/self/ns/pid"),
          ...(isWsl() ? { windows: "/mnt/c/Windows/System32/whoami.exe" } : {}),
        };
        const read = attempts.windows && existsSync(attempts.windows) ? [attempts.windows] : [];
        const cmd = this.wrap(
          first.place,
          [...this.options.self, "people-probe", JSON.stringify(attempts)],
          first.place.home,
          { read },
        );
        const said = await this.run(cmd, { env: first.login.env, timeoutMs: 30_000 });
        if (said.code !== 0) {
          const tail = said.stderr.trim().slice(-300);
          this.log.warn("the barrier between people does not work", { code: said.code, tail });
          return {
            code: "barrier_blocked",
            message: `This system does not let bubblewrap keep people apart${tail ? `: ${tail}` : "."}`,
          } satisfies NotApart;
        }
        const reached: unknown = JSON.parse(said.stdout);
        if (Array.isArray(reached) && !reached.length) return undefined;
        this.log.error("the barrier between people leaks", { reached: String(reached) });
        return {
          code: "barrier_leaks",
          message: `On this system a person could still reach ${String(reached)}.`,
        } satisfies NotApart;
      });
    } finally {
      for (const { place } of [first, second])
        await rm(place.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** An older kernel hides no socket that has no file, as a desktop's: then there must be none. */
  private exposed(): NotApart | undefined {
    if (canScope()) return undefined;
    const open = abstractListeners();
    if (open && !open.length) return undefined;
    // Any program names its own: only plain characters are told.
    const names = (open ?? [])
      .slice(0, 3)
      .map((name) => name.replace(/[^\w@./:-]/g, "?").slice(0, 80));
    const which = names.length
      ? ` (${names.join(", ")}${(open?.length ?? 0) > 3 ? ", …" : ""})`
      : "";
    return {
      code: "unsupported_system",
      message: `Programs of this computer listen on sockets that cannot be hidden from a team${which}. Keeping people apart here needs Linux 6.12 or later, with Landlock on, or none of those programs running.`,
    };
  }

  private userSockets(): string[] {
    const dir = `/run/user/${process.getuid?.()}`;
    return [join(dir, "bus"), join(dir, "systemd", "private")];
  }

  private async tryIt(): Promise<NotApart | undefined> {
    await this.sweep();
    const problem = await this.barrier();
    if (problem) return problem;
    await this.readGit();
    const loggedIn = await this.loggedIn();
    if (loggedIn) return undefined;
    return {
      code: "login_missing",
      message:
        "Claude Code has no login for the team on this computer, or no longer keeps it apart from the owner's.",
      fix: "devpit-node team enable",
    };
  }

  /**
   * Whether a person's CLI finds the team's login, as its own command says. It
   * has none in its config dir, so a yes also proves the login is kept apart.
   */
  async loggedIn(): Promise<boolean> {
    const bin = this.options.claudeBin();
    if (!bin) return false;
    await mkdir(this.loginDir, { recursive: true, mode: 0o700 });
    const work = await this.workOf(`probe-${randomBytes(8).toString("hex")}`);
    try {
      const cmd = work.wrap([bin, "auth", "status", "--json"], work.place.home);
      const { stdout } = await this.run(cmd, { env: work.login.env, timeoutMs: 30_000 });
      return Object(JSON.parse(stdout)).loggedIn === true;
    } catch {
      return false;
    } finally {
      await rm(work.place.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Where all of a person's is kept. */
  folderOf(personId: string): string {
    return join(this.options.dir, "each", nameOf(personId));
  }

  /** What runs for a person, or why nothing may. */
  async of(personId: string, profiles?: string[]): Promise<PersonWork> {
    if (this.problem)
      throw new PeopleError(
        "people_not_apart",
        `This computer does not keep the people of a team apart, so this did not start. ${this.problem.message}`,
      );
    if (this.leaving.has(personId))
      throw new PeopleError("person_leaving", "This person is being removed from this computer.");
    checkProfiles(profiles);
    return this.workOf(personId);
  }

  private async workOf(personId: string): Promise<PersonWork> {
    const dir = join(this.options.dir, "each", nameOf(personId));
    const place: PersonPlace = {
      dir,
      home: join(dir, "home"),
      config: join(dir, "claude"),
      cache: join(dir, "cache"),
      tmp: join(dir, "tmp"),
      agents: join(dir, "agents"),
    };
    await privateDir(this.options.dir);
    for (const path of [this.refusals, this.loginDir, dirname(this.channelPath)])
      await mkdir(path, { recursive: true, mode: 0o700 });
    for (const path of writable(place)) await mkdir(path, { recursive: true, mode: 0o700 });
    await writeRefusals(this.refusals);
    // Without it the CLI would begin with its first-run questions, and ask for a login.
    await writeFile(join(place.config, ".claude.json"), '{"hasCompletedOnboarding":true}\n', {
      flag: "wx",
      mode: 0o600,
    }).catch(() => {});
    const path = [this.refusals, ...this.pathOf()].join(delimiter);
    const login = teamLogin(this.loginDir, place, this.env, path);
    login.env = { ...login.env, ...this.git };
    return {
      place,
      login,
      dir: place.dir,
      wrap: (cmd, cwd, also) => this.wrap(place, cmd, cwd, also),
    };
  }

  private pathOf(): string[] {
    return (this.env.PATH ?? "/usr/bin:/bin")
      .split(delimiter)
      .filter((entry) => isAbsolute(entry) && !entry.startsWith("/mnt/"));
  }

  private hidden(): string[] {
    return [this.options.home, this.env.HOME || homedir()].map(
      (path) => tryCanonical(path) ?? path,
    );
  }

  private bwrap(): string | undefined {
    return this.options.bwrap
      ? this.options.bwrap()
      : (Bun.which("bwrap", { PATH: "/usr/bin:/bin:/usr/local/bin" }) ?? undefined);
  }

  private wrap(
    place: PersonPlace,
    cmd: string[],
    cwd: string,
    { write = [], read = [] }: { write?: string[]; read?: string[] } = {},
  ): string[] {
    const bin = this.bwrap();
    const [program, ...args] = cmd;
    if (!bin || !program) throw new PeopleError("people_not_apart", "bubblewrap is gone.");
    const claude = this.options.claudeBin();
    const programs = [...this.options.self, claude, program].filter(
      (path): path is string => path !== undefined && isAbsolute(path) && existsSync(path),
    );
    const view = {
      cwd,
      // Each by itself: in `place.dir` a person could put a link in the place of one of them.
      write: [...writable(place), this.loginDir, ...write],
      read: [
        ...toolFolders(this.env.PATH ?? ""),
        ...programs.flatMap((path) => [path, canonical(path)]),
        ...(this.options.read ?? []),
        this.refusals,
        // Its folder, not the socket itself: a node that starts again makes another.
        dirname(this.channelPath),
        ...read,
      ],
      tmp: place.tmp,
      hidden: this.hidden(),
      closed: this.closed,
    };
    const exposed = this.exposed();
    if (exposed) throw new PeopleError("people_not_apart", exposed.message);
    const whole = isAbsolute(program) ? program : Bun.which(program, { PATH: this.env.PATH ?? "" });
    if (!whole) throw new Error(`${program} was not found`);
    try {
      // Looked at again from inside, as bubblewrap mounts what is at the path when it starts.
      // What is in the node's home no person changes.
      const same = write.filter((path) => !within(path, this.options.home)).map(whichFolder);
      const enter = [...this.options.self, "people-enter", JSON.stringify(same)];
      return [...bubblewrap(bin, view), ...enter, whole, ...args];
    } catch (error) {
      if (error instanceof TooBroad) throw new PeopleError("folder_too_broad", error.message);
      throw error;
    }
  }

  /** The operator's name for commits, as their other settings of git are not shown. */
  private async readGit(): Promise<void> {
    const found: [string, string][] = [];
    for (const key of ["user.name", "user.email"]) {
      const said = await this.run(["git", "config", "--global", "--get", key], {
        env: this.env,
        timeoutMs: 5000,
      }).catch(() => undefined);
      if (said?.code === 0 && said.stdout.trim()) found.push([key, said.stdout.trim()]);
    }
    this.git = Object.fromEntries([
      ["GIT_CONFIG_COUNT", String(found.length)],
      ...found.flatMap(([key, value], i) => [
        [`GIT_CONFIG_KEY_${i}`, key],
        [`GIT_CONFIG_VALUE_${i}`, value],
      ]),
    ]);
  }

  /** Refuses a conversation that is another's: the operator's counts as one. */
  async checkConversation(id: string, personId: string, ownerConfig: string): Promise<void> {
    const mine = nameOf(personId);
    if (await holds(join(this.options.dir, "each", mine, "claude"), id)) return;
    const each = join(this.options.dir, "each");
    const others = (await readdir(each).catch(() => [])).filter(
      (name) => name !== mine && !name.startsWith("."),
    );
    const configs = [ownerConfig, ...others.map((name) => join(each, name, "claude"))];
    for (const config of configs)
      if (await holds(config, id))
        throw new PeopleError(
          "conversation_of_another",
          "This conversation was begun by another person, so it does not go on here.",
        );
  }

  /** Deletes what was kept of a person, once `end` ended what ran for them. May be asked again. */
  left(personId: string, end: () => Promise<void>): Promise<void> {
    const before = this.leaving.get(personId);
    if (before) return before;
    const run = (async () => {
      // Not before it is known below that they leave: nothing of theirs starts meanwhile.
      await Promise.resolve();
      await end();
      const dir = join(this.options.dir, "each", nameOf(personId));
      // Out of its place in one go: what is not deleted yet is nobody's any more.
      const gone = join(dirname(dir), `${LEFT}${randomBytes(8).toString("hex")}`);
      const moved = await rename(dir, gone).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      if (moved) await remove(gone);
    })().finally(() => this.leaving.delete(personId));
    this.leaving.set(personId, run);
    return run;
  }

  /** Deletes what a node that stopped in the middle of it left. */
  private async sweep(): Promise<void> {
    const each = join(this.options.dir, "each");
    for (const name of await readdir(each).catch(() => []))
      if (name.startsWith(LEFT))
        await remove(join(each, name)).catch((error: Error) =>
          this.log.error("what a person who left had is still here", { error: error.message }),
        );
  }
}
