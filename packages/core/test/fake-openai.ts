/** What the model asks for: a tool by name, or a patch. */
export type Call = Record<string, unknown>;
export type Asked = { instructions?: string; input: Record<string, unknown>[]; tools: unknown[] };

const sse = (events: (Call & { type: string })[]) =>
  new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

/**
 * A model that makes the calls it is told to and then says "Hello", and an MCP
 * server with two tools: what Codex needs to run with no account and no network.
 */
export class FakeOpenAi {
  calls: Call[] = [];
  refuses = false;
  /** What it answers instead, as an error. */
  fails: { status: number; message: string } | undefined;
  /** Every request, and the key it came with. */
  readonly asked: Asked[] = [];
  readonly keys: (string | null)[] = [];
  readonly ran: string[] = [];
  private readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => (new URL(req.url).pathname === "/mcp" ? this.mcp(req) : this.model(req)),
  });

  get url(): string {
    return `http://127.0.0.1:${this.server.port}/v1`;
  }

  get devpit() {
    const headers = { Authorization: "Bearer process-token" };
    return { type: "http", url: `http://127.0.0.1:${this.server.port}/mcp`, headers };
  }

  /** What its calls gave back, as the model read it. */
  get outputs(): string[] {
    const input = this.asked.at(-1)?.input ?? [];
    return input
      .filter(({ type }) => String(type).endsWith("_output"))
      .map(({ output, tools }) => JSON.stringify(output ?? tools));
  }

  stop = () => this.server.stop(true);

  private async model(req: Request): Promise<Response> {
    if (!req.url.endsWith("/responses")) return Response.json({ data: [], models: [] });
    this.keys.push(req.headers.get("authorization"));
    if (this.refuses)
      return Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 });
    if (this.fails) {
      const { status, message } = this.fails;
      return Response.json({ error: { message } }, { status });
    }
    const raw = new Uint8Array(await req.arrayBuffer());
    const packed = req.headers.get("content-encoding") === "zstd";
    const text = new TextDecoder().decode(packed ? Bun.zstdDecompressSync(raw) : raw);
    this.asked.push(JSON.parse(text));
    const id = `r${this.asked.length}`;
    const call = this.calls.shift();
    const item = call
      ? { ...call, id: `i-${id}`, call_id: `c-${id}` }
      : {
          type: "message",
          role: "assistant",
          id: `m-${id}`,
          content: [{ type: "output_text", text: "Hello" }],
        };
    const usage = {
      input_tokens: 14,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 16,
    };
    return sse([
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, usage } },
    ]);
  }

  private async mcp(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (req.headers.get("authorization") !== "Bearer process-token")
      return new Response(null, { status: 401 });
    const { id, method, params } = (await req.json()) as Call & {
      params: { name: string; protocolVersion: string };
    };
    if (id === undefined) return new Response(null, { status: 202 });
    const tool = (name: string) => ({
      name,
      description: `Says ${name}.`,
      inputSchema: { type: "object", properties: {} },
    });
    if (method === "tools/call") this.ran.push(params.name);
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "devpit", version: "1" },
          }
        : method === "tools/list"
          ? { tools: [tool("hello"), tool("bye")] }
          : { content: [{ type: "text", text: `ran ${params.name}` }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  }
}
