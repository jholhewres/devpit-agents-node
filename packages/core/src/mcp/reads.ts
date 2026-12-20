import { z } from "zod";
import { alone } from "../alone.ts";
import { readJson, writePrivateFile } from "../files.ts";
import { refusedRead } from "../sessions/mcp-reads.ts";

/** Asked about and not switched on: the latest are kept, for the page to offer. */
const MAX_ASKED = 50;
const MAX_TOOLS = 200;

const stored = z.object({
  /** Run unasked, by their whole names. */
  tools: z.array(z.string()).default([]),
  /** Asked about of late, the last one first. */
  asked: z.array(z.string()).default([]),
});
type Stored = z.infer<typeof stored>;

/**
 * The tools of other MCP servers sessions call without asking, set on this
 * computer only. Empty until a person switches one on; one whose name says that
 * it changes something is never taken.
 */
export class McpReads {
  private readonly noted = new Set<string>();

  constructor(readonly path: string) {}

  private async read(): Promise<Stored> {
    return stored.parse((await readJson(this.path)) ?? {});
  }

  private change(to: (kept: Stored) => Stored | undefined): Promise<void> {
    return alone(this.path, async () => {
      const next = to(await this.read());
      if (next) await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
    });
  }

  async list(): Promise<string[]> {
    return (await this.read()).tools.filter((tool) => !refusedRead(tool)).sort();
  }

  /** Those sessions were asked about that could be switched on. */
  async offered(): Promise<string[]> {
    const { tools, asked } = await this.read();
    return asked.filter((tool) => !tools.includes(tool) && !refusedRead(tool));
  }

  async add(tool: string): Promise<"name" | "changes" | "full" | undefined> {
    const refused = refusedRead(tool);
    if (refused) return refused;
    let full = false;
    await this.change(({ tools, asked }) => {
      full = tools.length >= MAX_TOOLS && !tools.includes(tool);
      return full ? undefined : { tools: [...new Set([...tools, tool])], asked };
    });
    return full ? "full" : undefined;
  }

  async remove(tool: string): Promise<boolean> {
    let had = false;
    await this.change(({ tools, asked }) => {
      had = tools.includes(tool);
      return had ? { tools: tools.filter((one) => one !== tool), asked } : undefined;
    });
    return had;
  }

  /** A session asked about this tool: once each for as long as the node runs. */
  noteAsked(tool: string): void {
    if (refusedRead(tool) || this.noted.has(tool) || this.noted.size >= 500) return;
    this.noted.add(tool);
    this.change(({ tools, asked }) => ({
      tools,
      asked: [tool, ...asked.filter((one) => one !== tool)].slice(0, MAX_ASKED),
    })).catch(() => this.noted.delete(tool));
  }
}
