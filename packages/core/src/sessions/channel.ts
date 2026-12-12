import { randomBytes } from "node:crypto";
import { chmod, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { privateDir } from "../files.ts";
import { ANSWER_SEC, MAX_BODY, type McpServer } from "../mcp/server.ts";

/**
 * The node's private Unix socket for sessions: their devpit MCP and hooks.
 * It lives in a 0700 folder, so no other local account can bind its name or
 * reach it; a session's token never travels over loopback TCP, whose port any
 * account could take while the node is down.
 */
export class SessionChannel {
  private server: ReturnType<typeof Bun.serve> | undefined;
  private opening: Promise<void> | undefined;

  constructor(
    readonly path: string,
    private readonly mcp: McpServer,
  ) {}

  /** Listens once; concurrent callers share the one listener. */
  open(): Promise<void> {
    this.opening ??= this.listen().catch((error: Error) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  private async listen(): Promise<void> {
    const dir = await privateDir(dirname(this.path));
    const path = join(dir, basename(this.path));
    // A socket a node left when it did not stop cleanly, or whatever a session put
    // there: moved aside first, as a folder it cannot empty would stay in the way.
    const aside = `${path}.${randomBytes(6).toString("hex")}`;
    await rename(path, aside).catch(() => {});
    await rm(aside, { recursive: true, force: true }).catch(() => {});
    this.server = Bun.serve({
      unix: path,
      maxRequestBodySize: MAX_BODY,
      fetch: (req, server) => {
        server.timeout(req, ANSWER_SEC);
        return this.mcp.handle(req, "unix");
      },
    });
    await chmod(path, 0o600);
  }

  close(): void {
    this.server?.stop(true);
    this.server = undefined;
    this.opening = undefined;
  }
}
