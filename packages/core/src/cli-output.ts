import { cliServerName, type TurnEvent } from "@devpit/protocol";

const MAX_TEXT = 64_000;
/** The most of a whole text. */
const WHOLE = 256_000;
export const clip = (text: string, max = MAX_TEXT) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** What a tool returned is shown, not kept: its start and its end say what it did. */
const TOOL_END = 8000;
export const ends = (text: string) =>
  text.length > 2 * TOOL_END
    ? `${text.slice(0, TOOL_END)}\n… ${text.length - 2 * TOOL_END} characters left out …\n${text.slice(-TOOL_END)}`
    : text;

/** An event as it is sent: cut only now, after what it holds of a key was hidden. */
export function sized(event: TurnEvent): TurnEvent {
  if (event.kind === "text_delta") return { ...event, text: clip(event.text) };
  if (event.kind === "text") return { ...event, text: clip(event.text, WHOLE) };
  return event.kind === "tool_result" ? { ...event, text: ends(event.text) } : event;
}
/** What a turn or a run ended with, and what it says of a failure. */
export const sizedResult = (text: string) => clip(text, WHOLE);
export const sizedError = (text: string) => clip(text, 2000);

export function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
export const str = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
export const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export type ServerStatus = NonNullable<InitEvent["mcp"]>[number]["status"];
type InitEvent = Extract<TurnEvent, { kind: "init" }>;
const MAX_SERVERS = 64;
/** Over all servers: names only, but an operator may have hundreds. */
const MAX_TOOLS = 512;

/** The MCP servers a CLI started with, as far as the wire takes them. */
export function startedServers(
  servers: { name: string; status: ServerStatus | undefined; tools: string[] }[],
): Pick<InitEvent, "mcp"> {
  let room = MAX_TOOLS;
  const mcp = servers.flatMap(({ name: said, status, tools }) => {
    const name = cliServerName.safeParse(said).data;
    if (!name || !status) return [];
    const own = tools.slice(0, room);
    room -= own.length;
    return [{ name, status, tools: own }];
  });
  return { mcp: mcp.slice(0, MAX_SERVERS) };
}

/**
 * Splits a byte stream into lines, holding at most `maxLine` characters of an
 * unfinished line. Stops when `signal` aborts, even if a child still holds the pipe.
 */
export async function* lines(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  maxLine = 4 * 1024 * 1024,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let dropping = false;
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { value, done } = await reader
        .read()
        .catch(() => ({ value: undefined, done: true as const }));
      if (done || !value) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!dropping) yield line;
        dropping = false;
        index = buffer.indexOf("\n");
      }
      if (buffer.length > maxLine) {
        buffer = "";
        dropping = true;
      }
    }
    if (buffer && !dropping && !signal?.aborted) yield buffer;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/** How much of the CLI's stderr is kept for the log. */
const STDERR_TAIL = 4096;
/** A child of the CLI may keep its output open after it exits: reading stops this long after. */
const DRAIN_MS = 500;

/** The last bytes of a stream, read as they come, so a chatty CLI cannot fill memory. */
async function lastBytes(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
    while (chunks.length > 1 && size - (chunks[0]?.length ?? 0) >= max)
      size -= chunks.shift()?.length ?? 0;
  }
  return new TextDecoder().decode(Buffer.concat(chunks)).slice(-max);
}

/** What the node reads of a CLI's process and writes to it, one JSON object a line. */
export function ioOf(
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">,
  { heard, keepErrors = false }: { heard?: () => void; keepErrors?: boolean } = {},
) {
  // Read even when not kept, so the CLI never waits on it.
  const errors = keepErrors
    ? lastBytes(proc.stderr, STDERR_TAIL).catch(() => "")
    : proc.stderr.pipeTo(new WritableStream()).then(
        () => "",
        () => "",
      );
  const drained = new AbortController();
  proc.exited.then(() => setTimeout(() => drained.abort(), DRAIN_MS));
  async function* read() {
    for await (const line of lines(proc.stdout, drained.signal)) {
      heard?.();
      yield line;
    }
  }
  return {
    lines: read(),
    write(message: object): void {
      // One that ended meanwhile says so by its end; unheard, the failed write, which fails
      // now or later, would end the node.
      const { stdin } = proc;
      void (async () => stdin.write(`${JSON.stringify(message)}\n`))().catch(() => {});
      void (async () => stdin.flush())().catch(() => {});
    },
    end: async (): Promise<void> => {
      await (async () => proc.stdin.end())().catch(() => {});
    },
    errors: () => Promise.race([errors, Bun.sleep(DRAIN_MS).then(() => "")]),
  };
}
