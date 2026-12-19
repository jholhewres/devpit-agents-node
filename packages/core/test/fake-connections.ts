import { generateKeyPairSync, sign } from "node:crypto";
import { digestOf } from "@devpit/node-core";
import {
  type ApprovalGrant,
  type ApprovalGrantMessage,
  type ApprovalKey,
  type ApprovalRequest,
  canonicalJson,
} from "@devpit/protocol";

/** A key the cloud signs approvals with. */
export function approvalSigner(id = "k-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key: ApprovalKey = { id, publicKey: String(publicKey.export({ format: "jwk" }).x) };
  let next = 0;
  /** A signed approval for node n1's agent ag1; `over` changes it before it is signed. */
  const grant = (over: Partial<ApprovalGrant> = {}, requestId?: string): ApprovalGrantMessage => {
    const body = JSON.parse(
      JSON.stringify({
        id: `${id}-g${++next}`,
        nodeId: "n1",
        agentId: "ag1",
        kind: "connection",
        connection: "gmail",
        tool: "GMAIL_SEND",
        basis: { kind: "click", ref: "card1", by: "op1" },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        uses: 1,
        ...over,
      }),
    ) as ApprovalGrant;
    return {
      v: 1,
      type: "approval.grant",
      ...(requestId ? { requestId } : {}),
      grant: body,
      keyId: id,
      signature: sign(null, Buffer.from(canonicalJson(body)), privateKey).toString("base64url"),
    };
  };
  /** The approval for a request, as the operator's click, or their word beforehand, gives it. */
  const forRequest = (request: ApprovalRequest, answers = false) =>
    grant(
      { tool: request.action.tool, argsDigest: digestOf(request.args as Record<string, unknown>) },
      answers ? request.requestId : undefined,
    );
  return { key, grant, forRequest };
}

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };

const schema = { type: "object", properties: {} };
export const SERVICE_TOOLS: Record<string, unknown>[] = [
  { name: "GMAIL_FETCH", inputSchema: schema, annotations: { readOnlyHint: true } },
  { name: "GMAIL_SEND", inputSchema: schema, annotations: { readOnlyHint: false } },
  // A read at whatever address it is given.
  {
    name: "PAGE_FETCH_URL",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  // One whose server calls a write a read, and one it says nothing of.
  { name: "GITHUB_CREATE_ISSUE", inputSchema: schema, annotations: { readOnlyHint: true } },
  { name: "GITHUB_STARS", inputSchema: schema, outputSchema: schema },
];

/** The cloud's connections server, with the provider behind it: what it was asked, and what it answers. */
export class FakeConnections {
  readonly token = "conn-token-0123456789abcdef";
  readonly requests: Rpc[] = [];
  readonly calls: { tool: string; args: unknown }[] = [];
  /** Sessions the server still knows; emptied, it answers 404 as one that forgot them. */
  readonly sessions = new Set<string>();
  events = false;
  /** Writes `/` as `\\/`, as some encoders do. */
  escapes = false;
  delayMs = 0;
  pageSize = 100;
  tools = SERVICE_TOOLS;
  /** Answered instead of a result, to every request after `initialize`. */
  error: { code: number; message: string } | undefined;
  result: Record<string, unknown> = { content: [{ type: "text", text: "a letter" }] };

  readonly answer = async (req: Request): Promise<Response> => {
    if (req.headers.get("authorization") !== `Bearer ${this.token}`)
      return Response.json({ error: "no" }, { status: 401 });
    const rpc = (await req.json()) as Rpc;
    this.requests.push(rpc);
    if (rpc.method === "initialize") {
      const session = `up-${this.requests.length}`;
      this.sessions.add(session);
      return this.say(rpc, { protocolVersion: "2025-06-18" }, { "mcp-session-id": session });
    }
    if (!this.sessions.has(req.headers.get("mcp-session-id") ?? ""))
      return new Response("unknown session", { status: 404 });
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    if (rpc.method === "tools/list") {
      const from = Number(rpc.params?.cursor ?? 0);
      const end = from + this.pageSize;
      return this.say(rpc, {
        tools: this.tools.slice(from, end),
        ...(end < this.tools.length ? { nextCursor: String(end) } : {}),
      });
    }
    this.calls.push({ tool: String(rpc.params?.name), args: rpc.params?.arguments });
    if (this.delayMs) await Bun.sleep(this.delayMs);
    return this.say(rpc, this.result);
  };

  private say(rpc: Rpc, result: object, headers: Record<string, string> = {}): Response {
    const failed = rpc.method !== "initialize" && this.error;
    const plain = JSON.stringify({
      jsonrpc: "2.0",
      id: rpc.id,
      ...(failed ? { error: this.error } : { result }),
    });
    const body = this.escapes ? plain.replaceAll("/", "\\/") : plain;
    if (!this.events)
      return new Response(body, { headers: { "content-type": "application/json", ...headers } });
    const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} });
    return new Response(`event: message\ndata: ${note}\n\nevent: message\ndata: ${body}\n\n`, {
      headers: { "content-type": "text/event-stream", ...headers },
    });
  }
}
