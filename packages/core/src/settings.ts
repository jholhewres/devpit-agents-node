import { entityId, type Limits, type NodeSettings, nodeSettings } from "@devpit/protocol";
import { z } from "zod";
import type { Detected } from "./detect.ts";
import { readJson, writePrivateFile } from "./files.ts";

export const DEFAULT_LIMITS: Required<Limits> = { maxSessions: 8, maxTurns: 4, maxExtractions: 1 };

const stored = z.object({
  /** The pairing the version belongs to; none in a file from before 0.3.1. */
  nodeId: entityId.optional(),
  version: z.number().int().min(0),
  // The wire's own rules: a stored value is always one settings.state can carry.
  name: z.string().trim().pipe(nodeSettings.shape.name).optional(),
});
type Stored = z.infer<typeof stored>;

/** What is set or found on the node only, and shown on the web. */
export type LocalReport = Pick<
  NodeSettings,
  | "terminalInput"
  | "permissions"
  | "assistantAnswers"
  | "assistantLevel"
  | "checks"
  | "cliProfiles"
  | "nanobotOperations"
>;

/** The node's own settings, with a version the cloud tells the newer by. */
export class SettingsStore {
  private value: Stored = { version: 0 };

  /** `nodeId`: the pairing in use. Another one's version does not count, its name does. */
  constructor(
    private readonly path: string,
    private readonly nodeId?: string,
  ) {}

  async load(): Promise<void> {
    const data = await readJson(this.path);
    if (data === undefined) return;
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid settings file at ${this.path}`);
    this.value = parsed.data;
    const { nodeId } = this;
    if (!nodeId || this.value.nodeId === nodeId) return;
    const { name } = this.value;
    await this.save(
      this.value.nodeId
        ? { nodeId, version: 0, ...(name ? { name } : {}) }
        : { ...this.value, nodeId },
    );
  }

  private async save(next: Stored): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
    this.value = next;
  }

  get version(): number {
    return this.value.version;
  }

  get name(): string | undefined {
    return this.value.name;
  }

  /** The most this computer takes, set on the node only. */
  ceiling: Required<Limits> = DEFAULT_LIMITS;

  get limits(): Required<Limits> {
    return this.ceiling;
  }

  /**
   * Starts over for a new pairing: another one's version does not count. The
   * name stays, or is the one the operator gave.
   */
  async begin(given?: string): Promise<void> {
    const held = stored.safeParse(await readJson(this.path).catch(() => undefined));
    const name = given ?? (held.success ? held.data.name : undefined);
    await this.save(stored.parse({ nodeId: this.nodeId, version: 0, ...(name ? { name } : {}) }));
  }

  /** The full settings the web sees, with what was detected and the read-only allow-list. */
  snapshot(base: {
    defaultName: string;
    os: NodeSettings["os"];
    arch: NodeSettings["arch"];
    nodeVersion: string;
    detected: Detected;
    folders: string[];
    automatic?: boolean;
    free?: boolean;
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
      allowList: {
        folders: base.folders,
        signed: false,
        mode: base.automatic ? "auto" : "list",
        ...(base.free ? { free: true } : {}),
      },
      limits: { ...this.ceiling, ceiling: this.ceiling },
      ...base.local,
    };
  }
}
