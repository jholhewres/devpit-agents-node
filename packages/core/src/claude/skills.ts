import { constants } from "node:fs";
import { type FileHandle, lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import { join, normalize, relative, sep } from "node:path";
import { z } from "zod";
import { changeable, ownEntry } from "../files.ts";
import { flatten } from "../mcp/data.ts";

/** One an agent may read: `plugin:name` when a plugin brings it. */
export type Skill = {
  name: string;
  description: string;
  /** The person's profile has it as a link to another folder. Where to is not told. */
  link?: true;
  /** Why it cannot be read. */
  out?: string;
};
export type SkillText = { ok: true; text: string; files: string[] } | { ok: false; reason: string };

/** Of one file; a longer one is not read at all. */
const MAX_BYTES = 128 * 1024;
const MAX_SKILLS = 300;
const MAX_FILES = 100;
const MAX_SEEN = 2000;
const MAX_DEPTH = 4;
const MAX_DESCRIPTION = 400;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;
const MAIN = "SKILL.md";
const NONE = "The skill has no such file.";

const plugins = z.object({
  plugins: z.record(
    z.string(),
    z.array(z.object({ scope: z.string().optional(), installPath: z.string() })),
  ),
});
const enabled = z.object({ enabledPlugins: z.record(z.string(), z.unknown()).optional() });

/** `from` is the folder above it that was looked at whole, with the way to it. */
type Place = { folder: string; from: string };
type Found = { name: string; link?: true } & (Place | { out: string });

const inside = (folder: string, path: string): boolean => {
  const way = relative(folder, path);
  return way !== "" && way !== ".." && !way.startsWith(`..${sep}`);
};

/** Each folder and file from below `from` down to `path`. */
function steps(from: string, path: string): string[] {
  const parts = relative(from, path).split(sep);
  return parts.map((_, at) => join(from, ...parts.slice(0, at + 1)));
}

const OTHERS = "Other accounts can change the file.";

/** Whether no other account can change a folder nor the way to it. */
const ours = (folder: string): Promise<boolean> =>
  // On Windows a folder has the rules of the one it is in, which was looked at.
  process.getuid
    ? ownEntry(folder).then(
        () => true,
        () => false,
      )
    : Promise.resolve(true);

/** A folder of `root`, a real one, when it is no link itself. */
async function unlinked(root: string, name: string): Promise<string | undefined> {
  const path = join(root, name);
  return (await realpath(path).catch(() => undefined)) === path ? path : undefined;
}

/** Whether what was opened is the file at `path`, no link on the way: a folder may change meanwhile. */
async function opened(file: FileHandle, path: string): Promise<boolean> {
  if (process.platform === "linux") return (await readlink(`/proc/self/fd/${file.fd}`)) === path;
  const [held, there] = [await file.stat({ bigint: true }), await lstat(path, { bigint: true })];
  return held.dev === there.dev && held.ino === there.ino && (await realpath(path)) === path;
}

/** A text file of a real folder, with no link on the way. */
async function textOf(
  { folder, from }: Place,
  name: string,
  /** Those another account could change, when already known. */
  known?: Set<string>,
): Promise<{ text: string } | { why: string }> {
  const path = join(folder, name);
  const none = { why: NONE };
  if (!inside(folder, path) || path.includes("\0")) return none;
  const parts = relative(folder, path).split(sep);
  // What a repository or a tool keeps beside it, keys among them.
  if (parts.some((part) => part.startsWith("."))) return none;
  const way = steps(from, path);
  const others = known ?? (await changeable(way));
  if (way.some((one) => others.has(one))) return { why: OTHERS };
  // Never waits on a pipe.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags).catch(() => undefined);
  if (!file) return none;
  try {
    const about = await file.stat();
    if (!about.isFile() || !(await opened(file, path))) return none;
    const uid = process.getuid?.();
    if (uid !== undefined && ((about.uid !== uid && about.uid !== 0) || about.mode & 0o002))
      return { why: OTHERS };
    if (about.size > MAX_BYTES) return { why: `The file is over ${MAX_BYTES / 1024} KB.` };
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await file.read(bytes, read, bytes.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read > MAX_BYTES) return { why: `The file is over ${MAX_BYTES / 1024} KB.` };
    const text = bytes.subarray(0, read).toString("utf8");
    return text.includes("\0") ? { why: "The file is not text." } : { text };
  } catch {
    return { why: "The file cannot be read." };
  } finally {
    await file.close();
  }
}

/**
 * What its head says, and the text below it. Of the head only what tells the skill apart
 * counts: the tools, hooks and model it asks for give a conversation nothing.
 */
function parted(text: string): { description: string; personOnly: boolean; body: string } {
  const head = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!head) return { description: "", personOnly: false, body: text };
  const body = text.slice(head[0].length);
  try {
    const said = Bun.YAML.parse(head[1] as string) as Record<string, unknown> | null;
    const about = said?.description;
    return {
      description: typeof about === "string" ? flatten(about).slice(0, MAX_DESCRIPTION) : "",
      // `yes` and "true" are texts to the reader: only a plain no is one.
      personOnly: ![undefined, null, false, "false"].includes(
        said?.["disable-model-invocation"] as string | boolean | null | undefined,
      ),
      body,
    };
  } catch {
    // Not known to be for agents.
    return { description: "", personOnly: true, body };
  }
}

/**
 * The skills of one Claude Code profile and of the plugins turned on in it, as text: nothing
 * of a skill runs, and nothing of a repository's is one. Read anew each time.
 */
export class ProfileSkills {
  constructor(
    private readonly configDir: string,
    /** Why a folder that a skill of the profile links to is not read, if it is not. */
    private readonly refuses: (real: string) => string | undefined = () =>
      "It is a link to another folder.",
  ) {}

  async list(): Promise<Skill[]> {
    const found = await this.found();
    const others = await changeable(
      found.flatMap((one) => ("out" in one ? [] : steps(one.from, join(one.folder, MAIN)))),
    );
    const all = await Promise.all(
      found.map(async (skill): Promise<Skill[]> => {
        const said = { name: skill.name, ...(skill.link ? { link: skill.link } : {}) };
        if ("out" in skill) return [{ ...said, description: "", out: skill.out }];
        const got = await textOf(skill, MAIN, others);
        // A folder of something else, or one not finished.
        if ("why" in got)
          return got.why === NONE ? [] : [{ ...said, description: "", out: got.why }];
        const { description, personOnly } = parted(got.text);
        return personOnly ? [] : [{ ...said, description }];
      }),
    );
    return all.flat();
  }

  /** The skill's text, or that of another file of its folder. */
  async read(name: string, file = MAIN): Promise<SkillText> {
    const skill = (await this.found(name)).find((one) => one.name === name);
    if (!skill) return { ok: false, reason: "No skill of that name in this agent's profile." };
    if ("out" in skill) return { ok: false, reason: skill.out };
    const main = await textOf(skill, MAIN);
    if ("why" in main) return { ok: false, reason: main.why };
    const { personOnly, body } = parted(main.text);
    if (personOnly) return { ok: false, reason: "That skill is kept for the person." };
    if (normalize(file) === MAIN)
      return { ok: true, text: body, files: await filesOf(skill.folder) };
    const got = await textOf(skill, file);
    return "why" in got
      ? { ok: false, reason: got.why }
      : { ok: true, text: got.text, files: await filesOf(skill.folder) };
  }

  /** Where each is now, or only the one named `only`. */
  private async found(only?: string): Promise<Found[]> {
    const base = await realpath(this.configDir).catch(() => undefined);
    if (!base) return [];
    const safe = await ours(base);
    const own = await unlinked(base, "skills");
    const out: Found[] = own ? await this.skillsIn(own, "", safe ? base : undefined, only) : [];
    for (const { name, folder } of safe ? await this.pluginsOn(base) : []) {
      const theirs = await unlinked(folder, "skills");
      if (theirs) out.push(...(await this.skillsIn(theirs, `${name}:`, base, only)));
    }
    const names = new Set<string>();
    return out.filter(({ name }) => !names.has(name) && names.add(name)).slice(0, MAX_SKILLS);
  }

  private async skillsIn(
    root: string,
    prefix: string,
    /** The profile's folder, unless another account could change it. */
    from: string | undefined,
    only?: string,
  ): Promise<Found[]> {
    const names = (await readdir(root).catch(() => [])).filter(
      (name) => NAME.test(name) && (only === undefined || prefix + name === only),
    );
    const out = await Promise.all(
      names.sort().map(async (each): Promise<Found[]> => {
        const name = prefix + each;
        const about = await lstat(join(root, each)).catch(() => undefined);
        if (about?.isDirectory())
          return [{ name, ...(from ? { folder: join(root, each), from } : { out: OTHERS }) }];
        // Only the person's own folder of skills may have links, and only at its top.
        if (!about?.isSymbolicLink() || prefix) return [];
        return [{ name, link: true, ...(await this.linked(root, each)) }];
      }),
    );
    return out.flat();
  }

  /** Where a link leads now, when that is a folder of the person's alone that may be read. */
  private async linked(root: string, name: string): Promise<Place | { out: string }> {
    const path = join(root, name);
    const folder = await realpath(path).catch(() => undefined);
    const about = folder && (await stat(folder).catch(() => undefined));
    if (!folder || !about) return { out: "The folder it links to is gone." };
    if (!about.isDirectory()) return { out: "It links to something that is not a folder." };
    try {
      await ownEntry(path);
      if (process.getuid && about.uid !== process.getuid()) throw new Error("another's");
    } catch {
      return { out: "Other accounts can change the folder it links to." };
    }
    const why = inside(root, folder) ? undefined : this.refuses(folder);
    return why ? { out: why } : { folder, from: folder };
  }

  /** Those installed for the person, not for one repository, and turned on in the profile. */
  private async pluginsOn(base: string): Promise<{ name: string; folder: string }[]> {
    const read = async <T>(shape: z.ZodType<T>, path: string): Promise<T | undefined> => {
      const got = await textOf({ folder: base, from: base }, path);
      try {
        return "text" in got ? shape.parse(JSON.parse(got.text)) : undefined;
      } catch {
        return undefined;
      }
    };
    const on = (await read(enabled, "settings.json"))?.enabledPlugins ?? {};
    const all = (await read(plugins, join("plugins", "installed_plugins.json")))?.plugins;
    const out = [];
    for (const [key, installs] of Object.entries(all ?? {})) {
      const name = key.split("@")[0] ?? "";
      if (on[key] !== true || !NAME.test(name)) continue;
      const path = installs.find(({ scope }) => scope === "user")?.installPath;
      const folder = path && (await realpath(path).catch(() => undefined));
      if (folder && inside(join(base, "plugins"), folder)) out.push({ name, folder });
    }
    return out;
  }
}

/** The other files of its folder; hidden ones and links are not told. */
async function filesOf(folder: string): Promise<string[]> {
  const out: string[] = [];
  let seen = 0;
  const walk = async (at: string, depth: number): Promise<void> => {
    const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
    // It may have become a link as it was read.
    if ((await realpath(at).catch(() => undefined)) !== at) return;
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (out.length >= MAX_FILES || ++seen > MAX_SEEN) return;
      if (entry.name.startsWith(".")) continue;
      const path = join(at, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH) await walk(path, depth + 1);
      else if (entry.isFile() && path !== join(folder, MAIN))
        out.push(flatten(relative(folder, path).split(sep).join("/")));
    }
  };
  await walk(folder, 0);
  return out;
}
