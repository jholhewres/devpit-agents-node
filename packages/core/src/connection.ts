import {
  type CloudToNode,
  decodeCloudToNode,
  encodeNodeToCloud,
  type Hello,
  MAX_MESSAGE_BYTES,
  type NodeToCloud,
  PROTOCOL_MAJOR,
  type RefusedReason,
  type Welcome,
  wireBytes,
} from "@devpit/protocol";
import { cloudEndpoint } from "./config.ts";
import { type Logger, silentLogger } from "./logger.ts";

export type ConnectionState =
  | { kind: "idle" }
  | { kind: "connecting"; attempt: number }
  | { kind: "online"; nodeId: string; accountId: string }
  | { kind: "offline"; attempt: number; retryInMs: number }
  | { kind: "refused"; reason: RefusedReason; message?: string }
  | { kind: "stopped" };

export type HelloPayload = Pick<Hello, "protocol" | "node" | "capabilities" | "turns">;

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
  /** Ceiling of the offline queue in UTF-16 characters of encoded JSON (default 8 Mi). */
  queueBytes?: number;
  /** Silence after welcome that marks the connection dead (default 2.5 heartbeats). */
  deadAfterMs?: number;
  /** How long to wait for the first message (welcome) after the socket opens. */
  welcomeTimeoutMs?: number;
  createSocket?: SocketFactory;
};

const defaultFactory: SocketFactory = (url, headers) =>
  // Bun's WebSocket client accepts headers on the upgrade request.
  new WebSocket(url, { headers } as unknown as string[]);

const nextId = () => `n${crypto.randomUUID().replaceAll("-", "")}`;

const QUEUE_BYTES = 8 * 1024 * 1024;
/**
 * Sent at once at most, then a pause. The cloud writes down what it gets one
 * message after the other, and drops a connection that has 64 waiting.
 */
const SLICE = 32;
const SLICE_MS = 100;
/** Frames this far past the message limit close the socket instead of being dropped. */
const FRAME_CEILING = 4 * MAX_MESSAGE_BYTES;

/**
 * The node's outbound WebSocket to the cloud: hello on open, welcome or
 * refused back, ping/pong, reconnect with backoff, a bounded queue while
 * offline, and only validated messages dispatched.
 */
export class Connection {
  private socket: WebSocket | undefined;
  private state: ConnectionState = { kind: "idle" };
  /** What waits to go out, offline or past a slice: encoded, so the ceiling counts what will be sent. */
  private queue: { id?: string; type: string; data: string }[] = [];
  private queuedBytes = 0;
  /** What a full queue lost, by type, until it is empty again: said at the first and at the end. */
  private readonly dropped = new Map<string, number>();
  /** How many of this slice went out, and what ends it. */
  private sent = 0;
  private pause: ReturnType<typeof setTimeout> | undefined;
  private pending = new Map<string, Pending>();
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private deadTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatMs = 30_000;
  private lastHeard = 0;
  private readonly log: Logger;

  constructor(private readonly options: ConnectionOptions) {
    this.log = options.logger ?? silentLogger;
    // The token travels only over TLS, or in the clear to this computer.
    cloudEndpoint(options.url);
  }

  get current(): ConnectionState {
    return this.state;
  }

  /**
   * From when what was said may not have been read: the cloud gives a link up after some
   * heartbeats with no answer, and meanwhile its own pings may still arrive.
   */
  get unsureSince(): number {
    return this.lastHeard - 4 * this.heartbeatMs;
  }

  /** Welcomed and able to send now: a socket already closing is not online. */
  get online(): boolean {
    return this.state.kind === "online" && this.socket?.readyState === WebSocket.OPEN;
  }

  /** More waits than goes out at once: what can wait where it is, such as a terminal's output, should. */
  get behind(): boolean {
    return this.queue.length > SLICE;
  }

  start(): void {
    // A refused node starts again only when asked, e.g. after pairing again.
    if (!["idle", "stopped", "refused"].includes(this.state.kind)) return;
    this.connect();
  }

  /** Refused before it asks: for what the cloud said to the node before this one. */
  refuse(reason: RefusedReason): void {
    this.setState({ kind: "refused", reason });
  }

  /** Connects again, so that the cloud hears a new hello; not while an answer is waited for. */
  renew(): boolean {
    if (!this.online || this.queue.length || this.pending.size) return false;
    this.socket?.close(1000, "hello again");
    return true;
  }

  stop(): void {
    // What waits for the next slice goes out with it: there is no later.
    this.endSlice();
    if (this.online) this.flush();
    this.endSlice();
    this.setState({ kind: "stopped" });
    this.clearTimers();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("connection stopped"));
      this.pending.delete(id);
      this.dropQueued(id);
    }
    this.socket?.close(1000, "stopping");
    this.socket = undefined;
  }

  /** Sends now or queues; false when the message was dropped for its size. */
  send(message: Outgoing): boolean {
    const data = encodeNodeToCloud(message);
    // Over the wire limit the cloud would drop it anyway: drop it here, alone.
    if (wireBytes(data) > MAX_MESSAGE_BYTES) {
      this.log.warn("dropped a message over the size limit", { type: message.type });
      return false;
    }
    const limit = this.options.queueLimit ?? 1000;
    const byteLimit = this.options.queueBytes ?? QUEUE_BYTES;
    // One message larger than the whole ceiling is dropped alone, not the backlog with it.
    if (data.length > byteLimit) {
      this.log.warn("dropped a message larger than the send queue", { type: message.type });
      return false;
    }
    this.queue.push({ ...(message.id ? { id: message.id } : {}), type: message.type, data });
    this.queuedBytes += data.length;
    if (this.online) this.flush();
    while (this.queue.length > limit || this.queuedBytes > byteLimit) {
      const oldest = this.queue.shift();
      if (!oldest) break;
      this.queuedBytes -= oldest.data.length;
      if (!this.dropped.size)
        this.log.warn("send queue full: the oldest messages are dropped", { type: oldest.type });
      this.dropped.set(oldest.type, (this.dropped.get(oldest.type) ?? 0) + 1);
    }
    return true;
  }

  /**
   * Sends now or not at all: for what may no longer be told by the time a queue goes.
   * False when there is no welcomed connection, or the message is over the size limit.
   */
  sendNow(message: Outgoing): boolean {
    if (!this.online) return false;
    const data = encodeNodeToCloud(message);
    if (wireBytes(data) > MAX_MESSAGE_BYTES) {
      this.log.warn("dropped a message over the size limit", { type: message.type });
      return false;
    }
    this.socket?.send(data);
    return true;
  }

  /** Sends a request and resolves with the cloud message whose `re` is its id. */
  request(message: Outgoing, timeoutMs: number): Promise<CloudToNode> {
    const id = message.id ?? nextId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A request nobody waits for any more is not sent after a reconnect.
        this.dropQueued(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (!this.send({ ...message, id } as Outgoing)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("too_large"));
      }
    });
  }

  private dropQueued(id: string): void {
    const index = this.queue.findIndex((q) => q.id === id);
    if (index === -1) return;
    this.queuedBytes -= this.queue[index]?.data.length ?? 0;
    this.queue.splice(index, 1);
  }

  /** Silence after which a welcomed connection is dead: 2.5 heartbeats unless set. */
  private deadAfterMs(): number {
    return this.options.deadAfterMs ?? this.heartbeatMs * 2.5;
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
      // A runtime may quote the header it rejects: the token never reaches the log.
      const text = String((error as Error).message).replaceAll(this.options.token, "[token]");
      this.log.warn("could not open the connection", { error: text });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    let welcomed = false;

    socket.onopen = () => {
      if (socket !== this.socket) return;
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
      // What comes behind a refusal is from a cloud this node is no longer of.
      if (socket !== this.socket || this.state.kind === "refused") return;
      const data = event.data as string | ArrayBuffer;
      const size = typeof data === "string" ? data.length : data.byteLength;
      // A frame far past the limit means a broken or hostile cloud: drop the socket.
      if (size > FRAME_CEILING) {
        this.log.warn("closed the connection after a frame far over the size limit", { size });
        socket.close(4009, "message too big");
        return;
      }
      const decoded = decodeCloudToNode(data);
      if (!decoded.ok) {
        this.log.warn("dropped an invalid message from the cloud", {
          code: decoded.error.code,
          type: decoded.error.type,
          ...(decoded.error.issues
            ? { issues: decoded.error.issues.map((i) => `${i.path}:${i.code}`).join(" ") }
            : {}),
        });
        return;
      }
      const message = decoded.message;
      this.lastHeard = Date.now();
      // Before welcome only the welcome deadline counts; a ping cannot stretch it.
      if (welcomed) this.armDeadTimer(this.deadAfterMs());
      switch (message.type) {
        case "welcome":
          welcomed = true;
          this.attempt = 0;
          this.heartbeatMs = message.heartbeatSec * 1000;
          this.armDeadTimer(this.deadAfterMs());
          // The backlog goes first; whatever the callbacks send comes after it.
          this.endSlice();
          this.flush();
          this.setState({ kind: "online", nodeId: message.nodeId, accountId: message.accountId });
          this.log.info("connected", { nodeId: message.nodeId });
          this.options.onOnline?.(message);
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
      this.endSlice();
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

  /** Sends what waits, in order, a slice at a time. */
  private flush(): void {
    while (this.sent < SLICE) {
      const next = this.queue.shift();
      if (!next) break;
      this.queuedBytes -= next.data.length;
      this.socket?.send(next.data);
      this.sent++;
    }
    if (!this.queue.length && this.dropped.size) {
      this.log.warn("messages dropped while the send queue was full", {
        dropped: [...this.dropped].map(([type, n]) => `${n} ${type}`).join(", "),
      });
      this.dropped.clear();
    }
    if (!this.sent) return;
    this.pause ??= setTimeout(() => {
      this.endSlice();
      if (this.online) this.flush();
    }, SLICE_MS);
  }

  private endSlice(): void {
    clearTimeout(this.pause);
    this.pause = undefined;
    this.sent = 0;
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
