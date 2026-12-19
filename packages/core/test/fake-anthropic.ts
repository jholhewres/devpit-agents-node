/** What the model does with the last thing it was told. */
type Act = { text: string } | { tool: string; input: Record<string, unknown> };
type Block = { type: string; text?: string; content?: unknown; tool_use_id?: string };
type Message = { role: string; content: string | Block[] };

/**
 * Stands for the model behind a real Claude Code, where there is no account to
 * log in with: it answers Anthropic's Messages API as `act` says.
 */
export class FakeAnthropic {
  readonly asked: string[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(act: (last: string, tools: string[]) => Act) {
    let next = 0;
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
        if (path !== "/v1/messages") return Response.json({}, { status: 404 });
        const body = (await req.json()) as {
          model: string;
          stream?: boolean;
          messages: Message[];
          tools?: { name: string }[];
        };
        const last = body.messages.findLast((m) => m.role === "user");
        const said =
          typeof last?.content === "string"
            ? last.content
            : (last?.content ?? [])
                .map((b) =>
                  b.type === "tool_result" ? `RESULT ${JSON.stringify(b.content)}` : b.text,
                )
                .join("\n");
        const tools = (body.tools ?? []).map((t) => t.name);
        this.asked.push(said);
        // Without tools it is the CLI's own small question, as for a title.
        const answer = tools.length ? act(said, tools) : { text: "ok" };
        const id = ++next;
        const block =
          "text" in answer
            ? { type: "text", text: "" }
            : { type: "tool_use", id: `toolu_${id}`, name: answer.tool, input: {} };
        const usage = { input_tokens: 10, output_tokens: 5 };
        const message = {
          id: `msg_${id}`,
          type: "message",
          role: "assistant",
          model: body.model,
          stop_reason: null,
          stop_sequence: null,
          usage,
        };
        const stop = "text" in answer ? "end_turn" : "tool_use";
        if (!body.stream)
          return Response.json({
            ...message,
            stop_reason: stop,
            content: [
              "text" in answer
                ? { ...block, text: answer.text }
                : { ...block, input: answer.input },
            ],
          });
        const delta =
          "text" in answer
            ? { type: "text_delta", text: answer.text }
            : { type: "input_json_delta", partial_json: JSON.stringify(answer.input) };
        const events = [
          { type: "message_start", message: { ...message, content: [] } },
          { type: "content_block_start", index: 0, content_block: block },
          { type: "content_block_delta", index: 0, delta },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage },
          { type: "message_stop" },
        ];
        return new Response(
          events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }
}
