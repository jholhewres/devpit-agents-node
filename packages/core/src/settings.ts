import {
  type EditableSettings,
  editableSettings,
  type Limits,
  type NodeSettings,
  type SettingsSet,
} from "@devpit/protocol";
import { z } from "zod";
import type { Detected } from "./detect.ts";
import { readJson, writePrivateFile } from "./files.ts";

export const DEFAULT_LIMITS: Required<Limits> = { maxSessions: 8, maxTurns: 4, maxExtractions: 1 };

const stored = z.object({
  version: z.number().int().min(0),
  // The wire's own rules: a stored value is always one settings.state can carry.
  name: editableSettings.shape.name,
  limits: editableSettings.shape.limits,
});
type Stored = z.infer<typeof stored>;

/** What is set or found on the node only, and shown on the web. */
export type LocalReport = Pick<
  NodeSettings,
  "terminalInput" | "permissions" | "assistantAnswers" | "checks"
>;

/** The node's editable settings, versioned; the web changes them with settings.set. */
export class SettingsStore {
  private value: Stored = { version: 0 };
  /** Changes run one at a time, so the version check and the write cannot interleave. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    const data = await readJson(this.path);
    if (data === undefined) return;
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid settings file at ${this.path}`);
    this.value = parsed.data;
  }

  get version(): number {
    return this.value.version;
  }

  get name(): string | undefined {
    return this.value.name;
  }

  /** The most this computer takes, set on the node only; the web's choice goes no higher. */
  ceiling: Required<Limits> | undefined;

  get limits(): Required<Limits> {
    const { ceiling } = this;
    const chosen = this.value.limits ?? {};
    if (!ceiling) return { ...DEFAULT_LIMITS, ...chosen };
    const low = (limit: keyof Limits) => Math.min(ceiling[limit], chosen[limit] ?? ceiling[limit]);
    return {
      maxSessions: low("maxSessions"),
      maxTurns: low("maxTurns"),
      maxExtractions: low("maxExtractions"),
    };
  }

  /** Keeps the name the operator gave at pairing; a later settings.set from the web still wins. */
  async setName(name: string): Promise<void> {
    const next: Stored = stored.parse({ ...this.value, name });
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
    this.value = next;
  }

  /** Applies a change only when its version is newer; returns whether it did. */
  apply(message: Pick<SettingsSet, "version" | "settings">): Promise<boolean> {
    const run = this.queue.then(() => this.applyNow(message));
    this.queue = run.catch(() => {});
    return run;
  }

  private async applyNow(message: Pick<SettingsSet, "version" | "settings">): Promise<boolean> {
    if (message.version <= this.value.version) return false;
    const change: EditableSettings = message.settings;
    const next: Stored = {
      ...this.value,
      version: message.version,
      ...(change.name !== undefined ? { name: change.name } : {}),
      ...(change.limits ? { limits: { ...this.value.limits, ...change.limits } } : {}),
    };
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
    this.value = next;
    return true;
  }

  /** The full settings the web sees, with what was detected and the read-only allow-list. */
  snapshot(base: {
    defaultName: string;
    os: NodeSettings["os"];
    arch: NodeSettings["arch"];
    nodeVersion: string;
    detected: Detected;
    folders: string[];
    local?: LocalReport;
  }): NodeSettings {
    return {
      name: this.value.name ?? base.defaultName,
      networkMode: "relay",
      os: base.os,
      arch: base.arch,
      nodeVersion: base.nodeVersion,
      clis: base.detected.clis,
      tmux: base.detected.tmux,
      allowList: { folders: base.folders, signed: false },
      limits: { ...this.limits, ...(this.ceiling ? { ceiling: this.ceiling } : {}) },
      ...base.local,
    };
  }
}
