import { DEVPIT_MCP_NAME, type TurnEvent } from "@devpit/protocol";
import { ends } from "./cli-output.ts";
import { toolPrefix } from "./mcp/names.ts";

/** A call the node's own MCP took: the proof that a step of a turn was one of its tools. */
export type ServedCall = {
  /** The CLI's id for it, from a CLI that sends one along. */
  id?: string | undefined;
  tool: string;
  args: unknown;
  /** What the node answered, once it did. */
  text?: string;
};

/** How long a step that looks like the node's waits for its call to come. */
const COMES_MS = 1000;
const PREFIX = toolPrefix(DEVPIT_MCP_NAME);
/** Tools of the node's that quote a session, and with it what any other server gave there. */
const QUOTE = new Set(["session_screen", "session_transcript"]);

/**
 * What the cloud is told of a turn's tools. Which one was used and whether it failed always
 * go; what it was given and gave only for a call the node itself answered, in the node's own
 * record of it. A name proves nothing: a server of the person's may have the node's.
 */
export class ToldTools {
  private readonly calls: ServedCall[] = [];
  private readonly matched = new Map<string, ServedCall>();
  private readonly waiting: { event: TurnEvent; until: number }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly send: (event: TurnEvent) => void,
    private readonly comesMs = COMES_MS,
  ) {}

  served(call: ServedCall): void {
    this.calls.push(call);
    this.pass();
  }

  /** In order: what comes after a step that waits for its call waits with it. */
  tell(event: TurnEvent): void {
    // Its result is here: the call came by now, or never will.
    if (event.kind === "tool_result")
      for (const each of this.waiting)
        if (each.event.kind === "tool_use" && each.event.toolUseId === event.toolUseId)
          each.until = 0;
    this.waiting.push({ event, until: Date.now() + this.comesMs });
    this.pass();
  }

  /** The turn is over: nothing waits any more. */
  end(): void {
    for (const each of this.waiting) each.until = 0;
    this.pass();
  }

  private pass(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (let next = this.waiting[0]; next; next = this.waiting[0]) {
      const { event, until } = next;
      if (event.kind === "tool_use") {
        const call = this.callOf(event);
        const left = until - Date.now();
        if (!call && event.name.startsWith(PREFIX) && left > 0) {
          this.timer = setTimeout(() => this.pass(), left);
          return;
        }
        if (call) this.matched.set(event.toolUseId, call);
        this.waiting.shift();
        this.send({ ...event, input: (call?.args ?? {}) as typeof event.input });
      } else if (event.kind === "tool_result") {
        const call = this.matched.get(event.toolUseId);
        const text = call && !QUOTE.has(call.tool) ? (call.text ?? "") : "";
        this.matched.delete(event.toolUseId);
        this.waiting.shift();
        this.send({ ...event, text: ends(text) });
      } else {
        this.waiting.shift();
        this.send(event);
      }
    }
  }

  /** The call this step was, taken out: each proves one step. */
  private callOf({ toolUseId, name, input }: TurnEvent & { kind: "tool_use" }) {
    if (!name.startsWith(PREFIX)) return undefined;
    const tool = name.slice(PREFIX.length);
    const at = this.calls.findIndex(
      (call) =>
        call.tool === tool &&
        (call.id !== undefined ? call.id === toolUseId : Bun.deepEquals(call.args, input)),
    );
    return at < 0 ? undefined : this.calls.splice(at, 1)[0];
  }
}
