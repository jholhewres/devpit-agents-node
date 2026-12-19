import {
  type ApprovalKey,
  type CloudToNode,
  decodeNodeToCloud,
  encodeCloudToNode,
  grantRequest,
  type NodeToCloud,
  PAIRING_PATHS,
  pollRequest,
} from "@devpit/protocol";
import type { ServerWebSocket } from "bun";

const POLL_SECRET = "q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3";

type Socket = ServerWebSocket<{ id: number; authorization: string | null }>;

export type FakeCloudOptions = {
  /** A fixed port, for a cloud that goes away and comes back; a free one without it. */
  port?: number;
  token?: string;
  /** What to answer a hello with; default welcome. */
  onHello?: (hello: NodeToCloud, cloud: FakeCloud) => CloudToNode | undefined;
  heartbeatSec?: number;
  /** While it holds, every connection is answered 503. */
  down?: () => boolean;
  /** What it says it understands past 1.1, in its welcome. */
  capabilities?: string[];
  /** Serve the device-grant pairing endpoints; the grant is approved on the second poll. */
  pairing?: { token: string; nodeId: string; accountId: string };
  /** What the cloud's connections server answers, under /relay/. */
  relay?: (req: Request) => Response | Promise<Response>;
  /** The keys a welcome names for approvals. */
  approvalKeys?: () => ApprovalKey[];
};

/** An in-process cloud for tests: the node WebSocket plus recorded traffic. */
export class FakeCloud {
  readonly received: { socket: number; message: NodeToCloud }[] = [];
  readonly raw: string[] = [];
  readonly authorizations: (string | null)[] = [];
  connections = 0;
  private sockets = new Map<number, Socket>();
  private waiters: { predicate: (m: NodeToCloud) => boolean; resolve: (m: NodeToCloud) => void }[] =
    [];
  readonly server: ReturnType<typeof Bun.serve>;

  constructor(private readonly options: FakeCloudOptions = {}) {
    let next = 0;
    this.server = Bun.serve<{ id: number; authorization: string | null }>({
      port: options.port ?? 0,
      hostname: "127.0.0.1",
      fetch: async (req, server) => {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/api/node/grants")) return this.pairingAnswer(req, path);
        if (path.startsWith("/relay/") && options.relay) {
          server.timeout(req, 60);
          return options.relay(req);
        }
        if (options.down?.()) return new Response("unavailable", { status: 503 });
        if (path !== "/node") return new Response("not found", { status: 404 });
        const authorization = req.headers.get("authorization");
        if (server.upgrade(req, { data: { id: ++next, authorization } })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.connections += 1;
          this.authorizations.push(ws.data.authorization);
          this.sockets.set(ws.data.id, ws);
        },
        message: (ws, data) => {
          const text = typeof data === "string" ? data : new TextDecoder().decode(data);
          this.raw.push(text);
          const decoded = decodeNodeToCloud(text);
          if (!decoded.ok) return;
          const message = decoded.message;
          this.received.push({ socket: ws.data.id, message });
          if (message.type === "hello") {
            const answer = this.options.onHello
              ? this.options.onHello(message, this)
              : ({
                  v: 1,
                  type: "welcome",
                  ...(message.id ? { re: message.id } : {}),
                  nodeId: "n1",
                  accountId: "acc1",
                  heartbeatSec: this.options.heartbeatSec ?? 30,
                  ...(this.options.approvalKeys
                    ? { approvalKeys: this.options.approvalKeys() }
                    : {}),
                  ...(this.options.capabilities ? { capabilities: this.options.capabilities } : {}),
                } as CloudToNode);
            if (answer) ws.send(encodeCloudToNode(answer));
          }
          for (const waiter of [...this.waiters]) {
            if (waiter.predicate(message)) {
              this.waiters.splice(this.waiters.indexOf(waiter), 1);
              waiter.resolve(message);
            }
          }
        },
        close: (ws) => {
          this.sockets.delete(ws.data.id);
        },
      },
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${this.server.port}/node`;
  }

  readonly grants: unknown[] = [];
  private polls = 0;

  private async pairingAnswer(req: Request, path: string): Promise<Response> {
    const pairing = this.options.pairing;
    if (!pairing || req.method !== "POST") return new Response("not found", { status: 404 });
    const body = await req.json().catch(() => ({}));
    // The node's requests are held to the shared contract, as the real cloud does.
    if (path === PAIRING_PATHS.grants) {
      const grant = grantRequest.safeParse(body);
      if (!grant.success) return new Response("bad grant", { status: 400 });
      this.grants.push(grant.data);
      return Response.json({
        grantId: "g1",
        userCode: "WDJB-MJHT",
        verificationUri: `http://127.0.0.1:${this.server.port}/pair`,
        pollSecret: POLL_SECRET,
        interval: 1,
        expiresIn: 60,
      });
    }
    if (path !== PAIRING_PATHS.poll) return new Response("not found", { status: 404 });
    const poll = pollRequest.safeParse(body);
    if (!poll.success || poll.data.grantId !== "g1" || poll.data.pollSecret !== POLL_SECRET)
      return new Response("bad poll", { status: 400 });
    this.polls += 1;
    if (this.polls < 2) return Response.json({ status: "pending" });
    return Response.json({
      status: "approved",
      nodeId: pairing.nodeId,
      accountId: pairing.accountId,
      token: pairing.token,
    });
  }

  get open(): number {
    return this.sockets.size;
  }

  /** Sends a message to every open node socket. */
  send(message: CloudToNode): void {
    const text = encodeCloudToNode(message);
    for (const ws of this.sockets.values()) ws.send(text);
  }

  sendRaw(text: string): void {
    for (const ws of this.sockets.values()) ws.send(text);
  }

  dropAll(): void {
    for (const ws of this.sockets.values()) ws.close(1012, "restart");
  }

  /** Resolves with the first received message (already or later) matching the predicate. */
  waitFor<T extends NodeToCloud["type"]>(
    type: T,
    predicate: (m: Extract<NodeToCloud, { type: T }>) => boolean = () => true,
    timeoutMs = 5000,
  ): Promise<Extract<NodeToCloud, { type: T }>> {
    const match = (m: NodeToCloud) =>
      m.type === type && predicate(m as Extract<NodeToCloud, { type: T }>);
    const found = this.received.find((r) => match(r.message));
    if (found) return Promise.resolve(found.message as Extract<NodeToCloud, { type: T }>);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
      this.waiters.push({
        predicate: match,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m as Extract<NodeToCloud, { type: T }>);
        },
      });
    });
  }

  messages<T extends NodeToCloud["type"]>(type: T): Extract<NodeToCloud, { type: T }>[] {
    return this.received
      .filter((r) => r.message.type === type)
      .map((r) => r.message as Extract<NodeToCloud, { type: T }>);
  }

  stop(): void {
    this.server.stop(true);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(check: () => boolean, timeoutMs = 5000, stepMs = 10): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(stepMs);
  }
}

export async function eventually(
  check: () => Promise<boolean>,
  timeoutMs = 5000,
  stepMs = 50,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(stepMs);
  }
}
