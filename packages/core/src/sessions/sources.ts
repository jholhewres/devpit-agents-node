import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** Which of the CLI's own settings a node's sessions and turns load. */
export const sourceChoice = z.enum(["user", "all"]);
export type SourceChoice = z.infer<typeof sourceChoice>;

const stored = z.object({ sources: sourceChoice });

/** The CLI's `--setting-sources` for a choice: `all` adds the folder's project and local settings. */
export function settingSources(choice: SourceChoice): string {
  return choice === "user" ? "user" : "user,project,local";
}

/**
 * The operator's choice of settings sources, set on the node only
 * (`devpit-node settings sources user|all`). No file is the default, `all`;
 * a file the node cannot read is the narrower `user`.
 */
export class SettingSources {
  constructor(private readonly path: string) {}

  async get(): Promise<SourceChoice> {
    const data = await readJson(this.path).catch(() => null);
    if (data === undefined) return "all";
    const parsed = stored.safeParse(data);
    return parsed.success ? parsed.data.sources : "user";
  }

  async set(sources: SourceChoice): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify({ sources }, null, 2)}\n`);
  }
}
