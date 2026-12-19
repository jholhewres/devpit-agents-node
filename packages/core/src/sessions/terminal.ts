import { open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { PROTOCOL_MAJOR, type TerminalOpen } from "@devpit/protocol";
import { writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { DevpitNode } from "../node.ts";
import { watchChanges } from "../watch.ts";
import { typedKind } from "./keys.ts";
import type { Panes, Snapshot } from "./panes.ts";
import type { Sessions } from "./sessions.ts";

/** Largest pane chunk sent in one terminal.output, in bytes (the wire allows more). */
export const TERMINAL_CHUNK_BYTES = 16_384;
/** Past this much pane output a stream closes; the web opens a new one from a fresh snapshot. */
const MAX_STREAM_BYTES = 64 * 1024 * 1024;
/** Most of the pane file read in one poll. */
const READ_BYTES = 1024 * 1024;
/** Lines of scrollback in a new stream's snapshot. */
const SNAPSHOT_LINES = 200;
/** Output is told by the system as it comes; this finds what an event did not. */
const POLL_MS = 1000;
const BEHIND_MS = 100;
/** Input dropped for a prompt that moved is told once in this long: a tap alone is two messages. */
const DROPPED_MS = 1000;
/** Terminal messages waiting their turn; past it, input is refused. */
const MAX_QUEUED = 256;

/** What draws a pane in an empty terminal of its size and leaves the cursor where the pane has it. */
function drawn({ lines, cursor }: Snapshot): string {
  // Counted from the last row: the scrollback above may have moved the first.
  const up = cursor.up ? `\x1b[${cursor.up}A` : "";
  const right = cursor.column ? `\x1b[${cursor.column}C` : "";
  return `\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[m\r${up}${right}${cursor.hidden ? "\x1b[?25l" : ""}`;
}

type CloseReason = "closed" | "session_ended" | "error";

type Stream = {
  streamId: string;
  sessionId: string;
  name: string;
  file: string;
  offset: number;
  seq: number;
  /** Set once the snapshot is out, so no piped byte goes before it. */
  timer?: ReturnType<typeof setInterval>;
  unwatch?: () => void;
  later?: ReturnType<typeof setTimeout>;
  reading: boolean;
  /** More came while it was read. */
  more: boolean;
  closed: boolean;
  /** Bytes typed from the web, logged when the stream closes. */
  typed: number;
  /** The first refused keystroke is logged; the rest would only repeat it. */
  refusedLogged: boolean;
  /** When it was last told that input was dropped for a prompt that moved. */
  droppedAt?: number;
};

export type TerminalsOptions = {
  node: DevpitNode;
  tmux: Panes;
  sessions: Sessions;
  dir: string;
  logger?: Logger;
  pollMs?: number;
  /** False reads only every `pollMs`, as where the system tells of no change. */
  events?: boolean;
  /** Past this many bytes of pane output a stream closes (default 64 MiB). */
  maxStreamBytes?: number;
  /** The operator's consent to typing from the web; without it, streams are watch-only. */
  input?: { allowed(): Promise<boolean> };
};

/** Live pane streams for the web (N3.6): only for sessions this node started. */
export class Terminals {
  private streams = new Map<string, Stream>();
  private readonly log: Logger;
  /**
   * Every terminal message runs after the one before it, in the order it
   * arrived: the node does not wait for a handler, so two keystrokes, or an
   * open and a close, would otherwise race to tmux.
   */
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  /**
   * The last open or close queued for each stream: a close is queued only when
   * it changes something, so closes cannot pile up, and never dropped after a re-open.
   */
  private lastQueued = new Map<string, { kind: "open" | "close" }>();
  /** A backlog's refusals are logged once, until the queue drains. */
  private backlogLogged = false;
  private stopped = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: TerminalsOptions) {
    this.log = options.logger ?? silentLogger;
    const { node } = options;
    node.on("terminal.open", (m) => {
      if (this.queued >= MAX_QUEUED) {
        this.backlog("terminal.open");
        node.sendError(
          { code: "busy", message: "The node has too many terminal requests waiting." },
          m.id,
          m.streamId,
        );
        return;
      }
      return this.track(m.streamId, "open", () => this.open(m));
    });
    node.on("terminal.input", (m) => {
      if (this.queued >= MAX_QUEUED) {
        this.backlog("terminal.input");
        node.sendError(
          { code: "input_backlog", message: "The terminal is not keeping up; input dropped." },
          m.id,
          m.streamId,
        );
        return;
      }
      // Keystrokes reach past every check a permission prompt gets: only the operator types.
      if (m.by && m.by.kind !== "operator") {
        this.log.warn("terminal input refused: only the operator types in a live terminal", {
          streamId: m.streamId,
          by: m.by.kind,
          ...(m.by.id ? { byId: m.by.id } : {}),
        });
        node.sendError(
          {
            code: "not_operator",
            message: "Only the operator types in a session's live terminal.",
          },
          m.id,
          m.streamId,
        );
        return;
      }
      return this.inOrder(() => this.input(m.streamId, Buffer.from(m.data, "base64"), m.id));
    });
    node.on("terminal.resize", (m) => {
      // A resize behind a backlog is stale by the time it runs: dropped.
      if (this.queued >= MAX_QUEUED) return;
      return this.inOrder(async () => {
        const stream = this.streams.get(m.streamId);
        if (stream) await options.tmux.resize(stream.name, m.cols, m.rows);
      });
    });
    node.on("terminal.close", (m) => {
      const last = this.lastQueued.get(m.streamId);
      // A close is already the last thing queued, or there is nothing to close.
      if (last?.kind === "close" || (!last && !this.streams.has(m.streamId))) return;
      return this.track(m.streamId, "close", () => this.close(m.streamId, "closed"));
    });
    this.unsubscribe = options.sessions.onEnded((sessionId) => {
      this.inOrder(() => this.closeSession(sessionId, "session_ended")).catch(() => {});
    });
  }

  private inOrder(run: () => Promise<void>): Promise<void> {
    this.queued++;
    const next = this.queue.then(run).finally(() => {
      this.queued--;
      if (!this.queued) this.backlogLogged = false;
    });
    this.queue = next.catch((error) => {
      this.log.error("terminal message failed", { error: (error as Error).message });
    });
    return next;
  }

  private track(streamId: string, kind: "open" | "close", run: () => Promise<void>): Promise<void> {
    const op = { kind };
    this.lastQueued.set(streamId, op);
    return this.inOrder(run).finally(() => {
      if (this.lastQueued.get(streamId) === op) this.lastQueued.delete(streamId);
    });
  }

  private backlog(type: string): void {
    if (this.backlogLogged) return;
    this.backlogLogged = true;
    this.log.warn("terminal requests refused: too many waiting", { type, queued: this.queued });
  }

  private async input(streamId: string, bytes: Uint8Array, re?: string): Promise<void> {
    const { node, tmux, input } = this.options;
    const stream = this.streams.get(streamId);
    // One whose session is closing is no longer typed into.
    if (!stream || !this.options.sessions.tmuxName(stream.sessionId)) {
      this.log.warn("terminal input refused: no such stream", { streamId });
      node.sendError(
        { code: "unknown_stream", message: "No open terminal stream with that id." },
        re,
        streamId,
      );
      return;
    }
    const allowed = (await input?.allowed()) ?? false;
    node.noteTerminalInput(allowed);
    if (!allowed) {
      if (!stream.refusedLogged)
        this.log.warn("terminal input refused: typing from the web is off on this node", {
          streamId,
          sessionId: stream.sessionId,
        });
      stream.refusedLogged = true;
      node.sendError(
        {
          code: "terminal_input_off",
          message:
            "Typing in the live terminal is off on this node. If you want it, run on the node: devpit-node terminal input allow",
        },
        re,
        streamId,
      );
      return;
    }
    const kind = typedKind(bytes);
    // Meant for what was on the screen a moment ago, it would choose in the prompt there now.
    if (
      (kind === "tap" || kind === "keys") &&
      this.options.sessions.promptMoves(stream.sessionId)
    ) {
      const now = Date.now();
      if (now - (stream.droppedAt ?? 0) < DROPPED_MS) return;
      stream.droppedAt = now;
      this.log.info(
        "terminal input dropped: a permission prompt was just answered, or just opened",
        {
          streamId,
          sessionId: stream.sessionId,
          kind,
        },
      );
      node.sendError(
        {
          code: "prompt_moving",
          message:
            "Not typed: a permission prompt was just answered, or just opened. Look at the screen and try again.",
        },
        re,
        streamId,
      );
      return;
    }
    if (!stream.typed)
      this.log.info("the web is typing in a live terminal", {
        streamId,
        sessionId: stream.sessionId,
      });
    this.options.sessions.typed(stream.sessionId, kind);
    this.log.debug("the web sent input to a live terminal", {
      streamId,
      sessionId: stream.sessionId,
      kind,
      bytes: bytes.length,
    });
    // Never which keys: only that one of the two that stop a turn came from the web.
    if (kind === "stop")
      this.log.info(`the web pressed ${bytes[0] === 3 ? "Ctrl-C" : "Esc"} in a live terminal`, {
        streamId,
        sessionId: stream.sessionId,
      });
    try {
      await tmux.bytes(stream.name, bytes);
      stream.typed += bytes.length;
    } catch (error) {
      this.log.warn("terminal input not typed", { streamId, error: (error as Error).message });
      node.sendError(
        { code: "not_typed", message: "The session's terminal does not answer; input dropped." },
        re,
        streamId,
      );
    }
  }

  private output(stream: Stream, bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i += TERMINAL_CHUNK_BYTES) {
      if (stream.closed) return;
      this.options.node.send({
        v: PROTOCOL_MAJOR,
        type: "terminal.output",
        streamId: stream.streamId,
        seq: stream.seq++,
        data: Buffer.from(bytes.subarray(i, i + TERMINAL_CHUNK_BYTES)).toString("base64"),
      });
    }
  }

  private async open(message: TerminalOpen): Promise<void> {
    const { node, tmux, sessions } = this.options;
    if (this.stopped) return;
    const name = sessions.tmuxName(message.sessionId);
    if (!name) {
      this.log.warn("terminal open refused: no such session", { sessionId: message.sessionId });
      node.sendError(
        { code: "unknown_session", message: "No such session on this node." },
        message.id,
        message.streamId,
      );
      return;
    }
    if (this.streams.has(message.streamId)) return;
    if (this.options.input) node.noteTerminalInput(await this.options.input.allowed());
    // One stream per session: the pane has one pipe.
    await this.closeSession(message.sessionId, "closed");
    // closeAll ran during the await: it could not see this stream.
    if (this.stopped) return;
    const file = join(this.options.dir, `term-${message.streamId}.out`);
    try {
      await writePrivateFile(file, "");
    } catch (error) {
      this.log.error("terminal stream file could not be written", {
        streamId: message.streamId,
        error: (error as Error).message,
      });
      node.send({
        v: PROTOCOL_MAJOR,
        type: "terminal.closed",
        streamId: message.streamId,
        reason: "error",
      });
      return;
    }
    const stream: Stream = {
      streamId: message.streamId,
      sessionId: message.sessionId,
      name,
      file,
      offset: 0,
      seq: 0,
      reading: false,
      more: false,
      closed: false,
      typed: 0,
      refusedLogged: false,
    };
    this.streams.set(message.streamId, stream);
    try {
      if (message.cols && message.rows) await tmux.resize(name, message.cols, message.rows);
      const snapshot = await tmux.pipeToFile(name, file, SNAPSHOT_LINES);
      this.output(stream, new TextEncoder().encode(drawn(snapshot)));
    } catch (error) {
      this.log.error("terminal stream could not pipe the pane; closed", {
        streamId: stream.streamId,
        error: (error as Error).message,
      });
      await this.close(stream.streamId, "error");
      return;
    }
    // Closed while the pipe was being set (session end, size limit, shutdown): undo it.
    // The node began shutting down while the pipe was being set: closeAll did not see this stream.
    if (this.stopped && !stream.closed) await this.close(stream.streamId, "closed");
    if (stream.closed) {
      await tmux.unpipe(name).catch(() => {});
      await rm(file, { force: true }).catch(() => {});
      return;
    }
    stream.timer = setInterval(() => this.read(stream), this.options.pollMs ?? POLL_MS);
    if (this.options.events !== false)
      stream.unwatch = watchChanges(file, () => void this.read(stream));
    // What came before the watch.
    void this.read(stream);
    this.log.info("terminal stream opened", {
      streamId: stream.streamId,
      sessionId: stream.sessionId,
    });
  }

  private async read(stream: Stream): Promise<void> {
    if (stream.closed) return;
    if (stream.reading) {
      stream.more = true;
      return;
    }
    // Pane output sent while offline would wait in the node's send queue and push out the
    // reports it owes the cloud: the stream ends, and the web opens a new one once back.
    if (this.options.node.connection?.online === false) {
      this.log.info("terminal stream closed: the node is offline", { streamId: stream.streamId });
      await this.close(stream.streamId, "error");
      return;
    }
    // Faster than the cloud takes it: it waits in its file, not before what others have to say.
    if (this.options.node.connection?.behind) {
      stream.later ??= setTimeout(() => {
        stream.later = undefined;
        void this.read(stream);
      }, BEHIND_MS);
      return;
    }
    stream.reading = true;
    try {
      const size = (await stat(stream.file)).size;
      if (size <= stream.offset) return;
      // The pane's output file only grows while the stream is open: it is bounded.
      if (size > (this.options.maxStreamBytes ?? MAX_STREAM_BYTES)) {
        this.log.warn("terminal stream reached its size limit; closed", {
          streamId: stream.streamId,
        });
        await this.close(stream.streamId, "error");
        return;
      }
      const handle = await open(stream.file, "r");
      try {
        const length = Math.min(size - stream.offset, READ_BYTES);
        const buffer = new Uint8Array(length);
        const { bytesRead } = await handle.read(buffer, 0, length, stream.offset);
        stream.offset += bytesRead;
        if (stream.offset < size) stream.more = true;
        this.output(stream, buffer.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.log.debug("terminal read failed", { error: (error as Error).message });
    } finally {
      stream.reading = false;
      if (stream.more) {
        stream.more = false;
        setImmediate(() => void this.read(stream));
      }
    }
  }

  private async closeSession(sessionId: string, reason: CloseReason): Promise<void> {
    for (const stream of [...this.streams.values()]) {
      if (stream.sessionId === sessionId) await this.close(stream.streamId, reason);
    }
  }

  async close(streamId: string, reason: CloseReason): Promise<void> {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    stream.closed = true;
    clearInterval(stream.timer);
    clearTimeout(stream.later);
    stream.unwatch?.();
    this.streams.delete(streamId);
    this.log.info("terminal stream closed", {
      streamId,
      sessionId: stream.sessionId,
      reason,
      typedBytes: stream.typed,
    });
    if (reason !== "session_ended") await this.options.tmux.unpipe(stream.name).catch(() => {});
    await rm(stream.file, { force: true }).catch(() => {});
    this.options.node.send({ v: PROTOCOL_MAJOR, type: "terminal.closed", streamId, reason });
  }

  /**
   * At startup, after sessions are restored: a node that stopped without
   * closing its streams left their panes piped to files nobody reads.
   */
  async reset(): Promise<void> {
    for (const name of await this.options.tmux.list().catch(() => [] as string[]))
      await this.options.tmux.unpipe(name).catch(() => {});
    const files = await readdir(this.options.dir).catch(() => [] as string[]);
    for (const file of files.filter((f) => /^term-.+\.out$/.test(f)))
      await rm(join(this.options.dir, file), { force: true }).catch(() => {});
  }

  /** At shutdown: closes every stream, and opens still queued do nothing. */
  async closeAll(): Promise<void> {
    this.stopped = true;
    this.unsubscribe();
    for (const id of [...this.streams.keys()]) await this.close(id, "closed");
  }
}
