import {
  type CloudToNode,
  decodeCloudToNode,
  encodeNodeToCloud,
  type Hello,
  type NodeToCloud,
  PROTOCOL_MAJOR,
  type RefusedReason,
  type Welcome,
} from "@devpit/protocol";
import { type Logger, silentLogger } from "./logger.ts";

export type ConnectionState =
  | { kind: "idle" }
  | { kind: "connecting"; attempt: number }
  | { kind: "online"; nodeId: string; accountId: string }
  | { kind: "offline"; attempt: number; retryInMs: number }
  | { kind: "refused"; reason: RefusedReason; message?: string }
  | { kind: "stopped" };

export type HelloPayload = Pick<Hello, "protocol" | "node" | "capabilities">;

type Outgoing = NodeToCloud;
type Pending = {
  resolve: (message: CloudToNode) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type SocketFactory = (url: string, headers: Record<string, string>) => WebSocket;

export type ConnectionOptions = {
  url: string;
  token: string;
  hello: () => HelloPayload;
  onMessage: (message: CloudToNode) => void;
  onOnline?: (welcome: Welcome) => void;
  onState?: (state: ConnectionState) => void;
  logger?: Logger;
  backoff?: { baseMs: number; maxMs: number };
  random?: () => number;
  /** Most messages kept while offline; the oldest are dropped past it. */
  queueLimit?: number;
  /** How long to wait for the first message (welcome) after the socket opens. */
  welcomeTimeoutMs?: number;
  createSocket?: SocketFactory;
};

const defaultFactory: SocketFactory = (url, headers) =>
  // Bun's WebSocket client accepts headers on the upgrade request.
  new WebSocket(url, { headers } as unknown as string[]);

let counter = 0;
const nextId = () => `n${Date.now().toString(36)}${(counter++).toString(36)}`;

/**
 * The node's outbound WebSocket to the cloud: hello on open, welcome or
 * refused back, ping/pong, reconnect with backoff, a bounded queue while
 * offline, and only validated messages dispatched.
 */
export class Connection {
  private socket: WebSocket | undefined;
  private state: ConnectionState = { kind: "idle" };
  private queue: Outgoing[] = [];
  private pending = new Map<string, Pending>();
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private deadTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatMs = 30_000;
  private readonly log: Logger;

  constructor(private readonly options: ConnectionOptions) {
    this.log = options.logger ?? silentLogger;
  }

  get current(): ConnectionState {
    return this.state;
  }

  get online(): boolean {
    return this.state.kind === "online";
  }

  start(): void {
    if (this.state.kind !== "idle" && this.state.kind !== "stopped") return;
    this.connect();
  }

  stop(): void {
    this.setState({ kind: "stopped" });
    this.clearTimers();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("connection stopped"));
      this.pending.delete(id);
    }
    this.socket?.close(1000, "stopping");
    this.socket = undefined;
  }

  /** Sends now when online, otherwise queues for the next welcome. */
  send(message: Outgoing): void {
    if (this.online && this.socket?.readyState === WebSocket.OPEN) {
      this.write(message);
      return;
    }
    this.queue.push(message);
    const limit = this.options.queueLimit ?? 1000;
    if (this.queue.length > limit) {
      const dropped = this.queue.splice(0, this.queue.length - limit);
      this.log.warn("send queue full, dropped oldest messages", { dropped: dropped.length });
    }
  }

  /** Sends a request and resolves with the cloud message whose `re` is its id. */
  request(message: Outgoing, timeoutMs: number): Promise<CloudToNode> {
    const id = message.id ?? nextId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ ...message, id } as Outgoing);
    });
  }

  private setState(state: ConnectionState): void {
    this.state = state;
    this.options.onState?.(state);
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.deadTimer) clearTimeout(this.deadTimer);
    this.retryTimer = undefined;
    this.deadTimer = undefined;
  }

  private write(message: Outgoing): void {
    this.socket?.send(encodeNodeToCloud(message));
  }

  private connect(): void {
    this.setState({ kind: "connecting", attempt: this.attempt });
    let socket: WebSocket;
    try {
      socket = (this.options.createSocket ?? defaultFactory)(this.options.url, {
        authorization: `Bearer ${this.options.token}`,
      });
    } catch (error) {
      this.log.warn("could not open the connection", { error: (error as Error).message });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    let welcomed = false;

    socket.onopen = () => {
      this.armDeadTimer(this.options.welcomeTimeoutMs ?? 15_000);
      socket.send(
        encodeNodeToCloud({
          v: PROTOCOL_MAJOR,
          type: "hello",
          id: nextId(),
          ...this.options.hello(),
        }),
      );
    };

    socket.onmessage = (event) => {
      if (socket !== this.socket) return;
      const decoded = decodeCloudToNode(event.data as string | ArrayBuffer);
      if (!decoded.ok) {
        this.log.warn("dropped an invalid message from the cloud", {
          code: decoded.error.code,
          type: decoded.error.type,
        });
        return;
      }
      const message = decoded.message;
      this.armDeadTimer(this.heartbeatMs * 2.5);
      switch (message.type) {
        case "welcome":
          welcomed = true;
          this.attempt = 0;
          this.heartbeatMs = message.heartbeatSec * 1000;
          this.armDeadTimer(this.heartbeatMs * 2.5);
          this.setState({ kind: "online", nodeId: message.nodeId, accountId: message.accountId });
          this.log.info("connected", { nodeId: message.nodeId });
          this.options.onOnline?.(message);
          this.flush();
          return;
        case "refused":
          this.log.error("the cloud refused this node", { reason: message.reason });
          this.clearTimers();
          this.setState({
            kind: "refused",
            reason: message.reason,
            ...(message.message ? { message: message.message } : {}),
          });
          socket.close(1000, "refused");
          return;
        case "ping":
          this.write({
            v: PROTOCOL_MAJOR,
            type: "pong",
            ...(message.id ? { re: message.id } : {}),
          });
          return;
      }
      if (!welcomed) {
        this.log.warn("dropped a message received before welcome", { type: message.type });
        return;
      }
      if (message.re && this.pending.has(message.re)) {
        const pending = this.pending.get(message.re);
        this.pending.delete(message.re);
        if (pending) {
          clearTimeout(pending.timer);
          pending.resolve(message);
        }
        return;
      }
      try {
        this.options.onMessage(message);
      } catch (error) {
        this.log.error("message handler failed", {
          type: message.type,
          error: (error as Error).message,
        });
      }
    };

    socket.onerror = () => {
      this.log.debug("connection error");
    };

    socket.onclose = (event) => {
      if (socket !== this.socket) return;
      this.socket = undefined;
      if (this.deadTimer) clearTimeout(this.deadTimer);
      if (this.state.kind === "stopped" || this.state.kind === "refused") return;
      this.log.warn("connection closed", { code: event.code });
      this.scheduleReconnect();
    };
  }

  private armDeadTimer(ms: number): void {
    if (this.deadTimer) clearTimeout(this.deadTimer);
    this.deadTimer = setTimeout(() => {
      this.log.warn("no message from the cloud in time, reconnecting");
      this.socket?.close(4000, "heartbeat timeout");
    }, ms);
  }

  private flush(): void {
    const queued = this.queue;
    this.queue = [];
    for (const message of queued) this.write(message);
  }

  private scheduleReconnect(): void {
    const { baseMs, maxMs } = this.options.backoff ?? { baseMs: 1000, maxMs: 30_000 };
    const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(this.attempt, 16));
    const random = this.options.random ?? Math.random;
    const delay = Math.round(ceiling / 2 + (random() * ceiling) / 2);
    this.attempt += 1;
    this.setState({ kind: "offline", attempt: this.attempt, retryInMs: delay });
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }
}
