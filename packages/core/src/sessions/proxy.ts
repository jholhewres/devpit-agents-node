import { isAbsolute } from "node:path";

/**
 * `devpit-node mcp-proxy [NAME]`: a session's stdio MCP server, the devpit
 * Agents MCP or the connections server NAME. Each JSON-RPC line from the CLI
 * goes to the node's private socket with the session's token; each answer
 * comes back as one line.
 */
export async function runMcpProxy(
  env: Record<string, string | undefined>,
  input: ReadableStream<Uint8Array>,
  write: (line: string) => void,
  connection?: string,
): Promise<void> {
  const socket = env.DEVPIT_NODE_SOCKET ?? "";
  const token = env.DEVPIT_SESSION_TOKEN ?? "";
  if (!isAbsolute(socket) || !token) return;
  const path = connection === undefined ? "mcp" : `connections/${encodeURIComponent(connection)}`;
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
      const response = await fetch(`http://localhost/${path}`, {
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
