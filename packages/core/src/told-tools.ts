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

const PREFIX = toolPrefix(DEVPIT_MCP_NAME);
/**
 * Tools of the node's that quote a session, and with it what any other server gave there, or the
 * person's own skills: their text stays on this computer, and so do the errors.
 */
const QUOTE = new Set(["session_screen", "session_transcript", "skills_list", "skill_read"]);

/** A file asked for by a way that leaves the skill is not told: it was refused, and may name a folder. */
const given = (call: ServedCall | undefined): unknown => {
  const args = (call?.args ?? {}) as { file?: unknown };
  if (call?.tool !== "skill_read" || args.file === undefined) return args;
  const { file, ...rest } = args;
  const within =
    typeof file === "string" && !/^[/\\~]|^[a-z]:|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(file);
  return within ? args : rest;
};

/**
 * What the cloud is told of a turn's tools. Which one was used and whether it failed always
 * go; what it was given and gave only for a call the node itself answered, in the node's own
 * record of it. A name proves nothing: a server of the person's may have the node's.
 */
export class ToldTools {
  private readonly calls: ServedCall[] = [];
  private readonly matched = new Map<string, ServedCall>();
  private readonly waiting: TurnEvent[] = [];
  /** Steps whose result came: their call came before it, or never will. */
  private readonly over = new Set<string>();
  private ended = false;

  constructor(private readonly send: (event: TurnEvent) => void) {}

  served(call: ServedCall): void {
    this.calls.push(call);
    this.pass();
  }

  /**
   * In order: what comes after a step that waits for its call waits with it. A CLI tells
   * several steps together and then makes their calls one by one.
   */
  tell(event: TurnEvent): void {
    if (event.kind === "tool_result") this.over.add(event.toolUseId);
    this.waiting.push(event);
    this.pass();
  }

  /** The turn is over: nothing waits any more. */
  end(): void {
    this.ended = true;
    this.pass();
  }

  private pass(): void {
    for (let event = this.waiting[0]; event; event = this.waiting[0]) {
      if (event.kind === "tool_use") {
        const call = this.callOf(event);
        const mayCome = !this.ended && !this.over.has(event.toolUseId);
        if (!call && mayCome && event.name.startsWith(PREFIX)) return;
        if (call) this.matched.set(event.toolUseId, call);
        this.waiting.shift();
        this.send({ ...event, input: given(call) as typeof event.input });
      } else if (event.kind === "tool_result") {
        const call = this.matched.get(event.toolUseId);
        const text = call && !QUOTE.has(call.tool) ? (call.text ?? "") : "";
        this.matched.delete(event.toolUseId);
        this.over.delete(event.toolUseId);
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
