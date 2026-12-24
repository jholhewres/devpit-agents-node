import { toolPrefix } from "../mcp/names.ts";
import type { ToolHint } from "../sessions/mcp-reads.ts";

const STATUS = {
  connected: "connected",
  failed: "failed",
  "needs-auth": "needs_auth",
  pending: "pending",
} as const;
export type ConnectorStatus = (typeof STATUS)[keyof typeof STATUS];

/** A server a turn's CLI has, as the CLI says; never its address, headers or what went wrong. */
export type Connector = {
  name: string;
  status: ConnectorStatus;
  /** What its server says of each tool it offers. */
  tools: Map<string, ToolHint>;
};

/** How often the CLI is asked while some servers still connect. */
const AGAIN_MS = 400;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** One server of the CLI's answer. That answer holds addresses and credentials: only this is kept. */
function connectorIn(value: unknown): Connector[] {
  const server = record(value);
  const status = STATUS[server?.status as keyof typeof STATUS];
  if (typeof server?.name !== "string" || !server.name || !status) return [];
  const tools = (Array.isArray(server.tools) ? server.tools : []).flatMap((each) => {
    const tool = record(each);
    const says = record(tool?.annotations);
    return typeof tool?.name === "string"
      ? [
          [
            tool.name,
            { readOnly: says?.readOnly === true, destructive: says?.destructive === true },
          ] as [string, ToolHint],
        ]
      : [];
  });
  return [{ name: server.name, status, tools: new Map(tools) }];
}

/**
 * What the CLI of one turn says of its MCP servers when it is asked on its input, which it
 * answers before any message and while a tool waits. One that does not know the question,
 * or says nothing in time, leaves this empty.
 */
export class Connectors {
  servers: Connector[] = [];
  private asked = 0;
  private closed = false;
  private readonly waiting = new Map<string, (answered: boolean) => void>();

  constructor(private readonly write: (line: string) => void) {}

  /** Takes a line of the CLI's output when it is an answer to `ask`. */
  hear(line: string): boolean {
    if (!line.slice(0, 200).includes('"control_response"')) return false;
    let response: Record<string, unknown> | undefined;
    try {
      const said = record(JSON.parse(line));
      if (said?.type !== "control_response") return false;
      response = record(said.response);
    } catch {
      return false;
    }
    const servers = record(response?.response)?.mcpServers;
    const answered = response?.subtype === "success" && Array.isArray(servers);
    if (answered) this.servers = servers.flatMap(connectorIn);
    this.waiting.get(String(response?.request_id))?.(answered);
    return true;
  }

  /** Asks how they are now; false when the CLI did not say in time. */
  async ask(ms: number): Promise<boolean> {
    if (this.closed) return false;
    const id = `devpit-${++this.asked}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<boolean>((resolve) => {
        this.waiting.set(id, resolve);
        timer = setTimeout(() => resolve(false), ms);
        const request = { subtype: "mcp_status" };
        this.write(`${JSON.stringify({ type: "control_request", request_id: id, request })}\n`);
      });
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      this.waiting.delete(id);
    }
  }

  /** Asks until none still connects, or for `settleMs` past the first answer: the slow ones come later. */
  async settle(answerMs: number, settleMs: number): Promise<boolean> {
    if (!(await this.ask(answerMs))) return false;
    const until = Date.now() + settleMs;
    while (this.servers.some((s) => s.status === "pending") && !this.closed) {
      const left = until - Date.now();
      if (left <= 0) break;
      await Bun.sleep(Math.min(AGAIN_MS, left));
      if (!(await this.ask(Math.max(until - Date.now(), AGAIN_MS)))) break;
    }
    return true;
  }

  /** Its CLI is gone: who waits for an answer stops. */
  close(): void {
    this.closed = true;
    for (const done of this.waiting.values()) done(false);
  }

  /** Whose tool this is, by its whole name; nothing when that cannot be told for sure. */
  of(tool: string, named: string | undefined): { server: Connector; tool: string } | undefined {
    // A CLI that does not say how its servers are still says whose tool it calls.
    if (!this.servers.length && named && tool.startsWith(toolPrefix(named)))
      return {
        server: { name: named, status: "connected", tools: new Map() },
        tool: tool.slice(toolPrefix(named).length),
      };
    const fits = this.servers.filter(
      (s) => tool.startsWith(toolPrefix(s.name)) && (named === undefined || s.name === named),
    );
    const [server, ...more] = fits;
    if (!server || more.length) return undefined;
    return { server, tool: tool.slice(toolPrefix(server.name).length) };
  }
}

const HOW: [ConnectorStatus, string][] = [
  ["connected", "Ready"],
  ["pending", "Still connecting, may be ready later in this turn"],
  ["failed", "Out of this turn, they failed to connect"],
  ["needs_auth", "Out of this turn, the operator has to log in to them in Claude Code"],
];

/** What a turn is told of its CLI's own servers: names alone, each under how it is. */
export function connectorsSaid(servers: Connector[], given: string[], out: string[]): string {
  const own = servers.filter((s) => !given.includes(s.name));
  const lines = HOW.flatMap(([status, how]) => {
    const names = own.filter((s) => s.status === status).map((s) => s.name);
    return names.length ? [`${how}: ${names.join(", ")}`] : [];
  });
  if (out.length) lines.push(`Switched off for this agent or left out: ${out.join(", ")}`);
  return lines.join("\n");
}
