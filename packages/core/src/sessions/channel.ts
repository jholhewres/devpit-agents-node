import { chmod, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { privateDir } from "../files.ts";
import { MAX_BODY, type McpServer } from "../mcp/server.ts";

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
    // A socket a node left when it did not stop cleanly; the folder is the node's own.
    await rm(path, { force: true });
    this.server = Bun.serve({
      unix: path,
      maxRequestBodySize: MAX_BODY,
      fetch: (req) => this.mcp.handle(req, "unix"),
    });
    await chmod(path, 0o600);
  }

  close(): void {
    this.server?.stop(true);
    this.server = undefined;
    this.opening = undefined;
  }
}

/**
 * `devpit-node mcp-proxy`: a session's stdio MCP server. Each JSON-RPC line
 * from the CLI goes to the node's private socket with the session's token;
 * each answer comes back as one line.
 */
export async function runMcpProxy(
  env: Record<string, string | undefined>,
  input: ReadableStream<Uint8Array>,
  write: (line: string) => void,
): Promise<void> {
  const socket = env.DEVPIT_NODE_SOCKET ?? "";
  const token = env.DEVPIT_SESSION_TOKEN ?? "";
  if (!isAbsolute(socket) || !token) return;
  const relay = async (line: string): Promise<void> => {
    let id: unknown;
    try {
      id = (JSON.parse(line) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    const fail = (message: string) => {
      if (typeof id === "string" || typeof id === "number")
        write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
    };
    try {
      const response = await fetch("http://localhost/mcp", {
        unix: socket,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: line,
      });
      if (response.status === 202) return;
      const text = (await response.text()).trim();
      // Only a JSON-RPC answer goes to the CLI; anything else becomes an error for the request.
      let answer: { jsonrpc?: unknown } | undefined;
      try {
        answer = JSON.parse(text) as { jsonrpc?: unknown };
      } catch {
        answer = undefined;
      }
      if (answer?.jsonrpc === "2.0") write(JSON.stringify(answer));
      else fail(`The devpit node answered ${response.status}.`);
    } catch {
      fail("The devpit node is not reachable.");
    }
  };
  const decoder = new TextDecoder();
  let buffer = "";
  const pending: Promise<void>[] = [];
  for await (const chunk of input) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      // Answered as they finish: a slow tool call holds up no other request.
      if (line) pending.push(relay(line));
    }
  }
  if (buffer.trim()) pending.push(relay(buffer.trim()));
  await Promise.all(pending);
}
