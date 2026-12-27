import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { privateDir, readJson, writePrivateFile } from "../files.ts";
import { alive, type Root, rootOf } from "../processes.ts";
import type { Hosted } from "./host.ts";
import {
  type Launch,
  type Pane,
  PaneSilent,
  type Panes,
  type Size,
  type Snapshot,
} from "./panes.ts";

const NAME = /^dp-[A-Za-z0-9_-]{1,128}$/;
const ANSWER_MS = 10_000;
/** How long one just started has to listen, and one told to end to go. */
const START_MS = 20_000;
const END_MS = 5_000;
/** One that did not answer is asked again after this long. */
const RETRY_MS = 5_000;

const record = z.object({
  /** The file name of its socket, beside the record. */
  socket: z.string().regex(/^[0-9a-f]{12}\.sock$/),
  secret: z.string().min(32),
  pid: z.number().int().min(2),
  started: z.string().min(1),
});
type Record_ = z.infer<typeof record>;

/** There is no such session: its host is gone. */
class Gone extends Error {
  constructor() {
    super("no such session");
  }
}

/**
 * The sessions' terminals where there is no tmux: a process for each
 * (`hostSession`), which the node reaches by a socket in a folder of its own.
 */
export class HostedPanes implements Panes {
  onSilence: (silent: boolean) => void = () => {};
  /** Those that did not answer, and when each may be asked again. */
  private readonly silences = new Map<string, number>();

  constructor(
    private readonly dir: string,
    /** How a host is started: argv of `devpit-node session-host`. */
    private readonly command: string[],
  ) {}

  get silent(): boolean {
    return this.silences.size > 0;
  }

  private hush(name: string, until: number | undefined): void {
    const was = this.silent;
    if (until === undefined) this.silences.delete(name);
    else this.silences.set(name, until);
    if (was !== this.silent) this.onSilence(this.silent);
  }

  private path(name: string): string {
    if (!NAME.test(name)) throw new Error("invalid session name");
    return join(this.dir, `${name}.json`);
  }

  private async recordOf(name: string): Promise<Record_ | undefined> {
    const read = record.safeParse(await readJson(this.path(name)).catch(() => undefined));
    return read.success ? read.data : undefined;
  }

  /** Asks a session's host; throws `Gone` without one and `PaneSilent` without an answer. */
  private async ask<T>(name: string, what: string, asked: object = {}, ms = ANSWER_MS): Promise<T> {
    const host = await this.recordOf(name);
    if (!host) throw new Gone();
    const again = this.silences.get(name);
    if (again !== undefined && Date.now() < again) throw new PaneSilent(true);
    let response: Response;
    let said: string;
    try {
      response = await fetch(`http://localhost/${what}`, {
        unix: join(this.dir, host.socket),
        method: "POST",
        headers: { authorization: `Bearer ${host.secret}` },
        body: JSON.stringify(asked),
        signal: AbortSignal.timeout(ms),
      });
      said = await response.text();
    } catch {
      const there = alive([host]).length > 0;
      this.hush(name, there ? Date.now() + RETRY_MS : undefined);
      throw there ? new PaneSilent(false) : new Gone();
    }
    this.hush(name, undefined);
    if (!response.ok) throw new Error(said || `the session's terminal said ${response.status}`);
    return JSON.parse(said) as T;
  }

  async launch({ name, cwd, env, command, exitFile }: Launch): Promise<void> {
    const path = this.path(name);
    const dir = await privateDir(this.dir);
    if (await this.recordOf(name)) {
      if (!(await this.kill(name))) throw new PaneSilent(true);
    }
    // One that was opened before under this id left its own.
    await rm(exitFile, { force: true });
    const socket = `${randomBytes(6).toString("hex")}.sock`;
    const secret = randomBytes(32).toString("base64url");
    const proc = Bun.spawn(this.command, {
      cwd: "/",
      env,
      // It has its own console, with no window, and stays when the node goes.
      detached: true,
      windowsHide: true,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    proc.unref();
    try {
      const root: Root | undefined = rootOf(proc.pid);
      if (!root) throw new Error("the session's host ended at once");
      await writePrivateFile(path, JSON.stringify({ socket, secret, ...root } satisfies Record_));
      // On its stdin: the environment's values are never on a command line, nor on the disk.
      const hosted: Hosted = {
        socket: join(dir, socket),
        secret,
        cwd,
        env,
        command,
        exitFile,
        cols: 200,
        rows: 50,
      };
      proc.stdin.write(JSON.stringify(hosted));
      await proc.stdin.end();
      const deadline = Date.now() + START_MS;
      for (;;) {
        const up = await this.ask(name, "state").then(
          () => true,
          () => false,
        );
        // Not listening yet is no silence.
        this.hush(name, undefined);
        if (up) return;
        if (proc.exitCode !== null) throw new Error(`the session's host ended: ${proc.exitCode}`);
        if (Date.now() > deadline) throw new Error("the session's host did not start");
        await Bun.sleep(50);
      }
    } catch (error) {
      proc.kill("SIGKILL");
      await this.forget(name, socket);
      throw error;
    }
  }

  private async forget(name: string, socket: string): Promise<void> {
    this.hush(name, undefined);
    await rm(join(this.dir, socket), { force: true }).catch(() => {});
    await rm(this.path(name), { force: true }).catch(() => {});
  }

  async list(): Promise<string[]> {
    return [...((await this.panes())?.keys() ?? [])];
  }

  async kill(name: string): Promise<boolean> {
    const host = await this.recordOf(name);
    if (!host) return true;
    // One that answers no more still ends: it is known by its pid and start.
    await this.ask(name, "end", {}, 2000).catch(() => {});
    const deadline = Date.now() + END_MS;
    while (alive([host]).length) {
      if (Date.now() > deadline - END_MS / 2)
        try {
          process.kill(host.pid, "SIGKILL");
        } catch {
          // It ended by itself.
        }
      if (Date.now() > deadline) return false;
      await Bun.sleep(50);
    }
    await this.forget(name, host.socket);
    return true;
  }

  screen(name: string): Promise<string[]> {
    return this.ask<string[]>(name, "screen").catch(() => []);
  }

  capture(name: string, lines: number, escapes = false): Promise<string[]> {
    return this.ask<string[]>(name, "capture", { lines: Math.max(1, lines), escapes }).catch(
      () => [],
    );
  }

  async panesOf(name: string): Promise<Pane[] | undefined> {
    try {
      return [await this.ask<Pane>(name, "state")];
    } catch (error) {
      return error instanceof Gone ? [] : undefined;
    }
  }

  async panes(): Promise<Map<string, Pane> | undefined> {
    const names = (await readdir(this.dir).catch(() => [] as string[]))
      .filter((file) => file.endsWith(".json"))
      .map((file) => basename(file, ".json"))
      .filter((name) => NAME.test(name));
    const panes = new Map<string, Pane>();
    await Promise.all(
      names.map(async (name) => {
        const own = await this.panesOf(name);
        if (own?.[0]) panes.set(name, own[0]);
        // One host's silence says nothing of the others, nor that its session ended.
        else if (!own) panes.set(name, { dead: false });
        else await this.sweep(name);
      }),
    );
    return panes;
  }

  /** Takes away what a host that is gone left, unless another has its name by now. */
  private async sweep(name: string): Promise<void> {
    const host = await this.recordOf(name);
    if (host && !alive([host]).length) await this.forget(name, host.socket);
  }

  /** Nobody types in one but through the node. */
  async lastInput(): Promise<number> {
    return 0;
  }

  async paste(name: string, text: string, ready?: () => Promise<boolean>): Promise<boolean> {
    if (ready && !(await ready())) return false;
    await this.ask(name, "paste", { text });
    return true;
  }

  /** It is typed as it is handed over. */
  async unpasted(): Promise<boolean> {
    return false;
  }

  async keys(name: string, ...keys: string[]): Promise<void> {
    await this.ask(name, "keys", { keys });
  }

  async bytes(name: string, data: Uint8Array): Promise<void> {
    if (data.length) await this.ask(name, "bytes", { data: Buffer.from(data).toString("base64") });
  }

  pipeToFile(name: string, file: string, history = 0): Promise<Snapshot> {
    return this.ask<Snapshot>(name, "pipe", { file, history });
  }

  async unpipe(name: string): Promise<void> {
    await this.ask(name, "unpipe").catch(() => {});
  }

  /** Its screen is kept by the web's own terminal. */
  async growsAsWeb(): Promise<boolean> {
    return true;
  }

  async resize(name: string, cols: number, rows: number): Promise<Size | undefined> {
    const size = { cols, rows };
    // A host opened by an older version answers nothing, and did it.
    return this.ask<Size | null>(name, "resize", size).then(
      (has) => has ?? size,
      () => undefined,
    );
  }
}
