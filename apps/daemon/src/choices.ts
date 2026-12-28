import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Logger, readJson, writePrivateFile } from "@devpit/node-core";
import type { CommandContext } from "./context.ts";
import { type LocalSettings, READERS } from "./local-settings.ts";

/** What each choice was when last seen: as the log says it, and its digest to compare by. */
type Seen = { said: string; digest: string };

function parseSeen(value: unknown): Record<string, Seen> {
  const out: Record<string, Seen> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [key, entry] of Object.entries(value)) {
    const { said, digest } = (entry ?? {}) as Partial<Seen>;
    if (typeof said === "string" && typeof digest === "string") out[key] = { said, digest };
  }
  return out;
}

/** How the log says a choice: a command's arguments may hold a key, so only how many there are. */
function say(key: keyof LocalSettings, value: unknown): string {
  return key === "mcp.commands" ? `${(value as string[]).length}` : JSON.stringify(value);
}

/**
 * Keeps in this computer's log each change of what the operator allows, made
 * while the node runs or while it did not. Not a guard: whoever can change a
 * choice runs as this account and could change the log too.
 */
export class ChoiceLog {
  private known: Record<string, Seen> | undefined;
  private readonly unreadable = new Set<string>();
  private looking = false;

  constructor(
    private readonly ctx: CommandContext,
    private readonly logger: Logger,
  ) {}

  get path(): string {
    return join(this.ctx.paths.home, "choices.json");
  }

  async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      await this.compare();
    } finally {
      this.looking = false;
    }
  }

  private async compare(): Promise<void> {
    this.known ??= parseSeen(
      await readJson(this.path).catch((error: Error) => {
        this.logger.warn(
          "the choices last seen cannot be read: what changed before now is not known",
          {
            error: error.message,
          },
        );
        return undefined;
      }),
    );
    let changed = false;
    for (const key of Object.keys(READERS) as (keyof LocalSettings)[]) {
      // The allow-list logs its own, and the switch itself says the other.
      if (key === "folders" || key === "mcp.cli-servers.choice") continue;
      let value: unknown;
      try {
        value = await READERS[key](this.ctx);
        this.unreadable.delete(key);
      } catch (error) {
        if (!this.unreadable.has(key))
          this.logger.warn("a choice of this node cannot be read", {
            choice: key,
            error: (error as Error).message,
          });
        this.unreadable.add(key);
        continue;
      }
      const said = say(key, value);
      const digest = createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const before = this.known[key];
      if (before?.digest === digest) continue;
      if (before)
        this.logger.warn("a choice of this node changed", {
          choice: key,
          from: before.said,
          to: said,
        });
      this.known[key] = { said, digest };
      changed = true;
    }
    if (changed) await writePrivateFile(this.path, `${JSON.stringify(this.known, null, 2)}\n`);
  }
}
