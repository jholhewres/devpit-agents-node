import { open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { PROTOCOL_MAJOR, type TerminalOpen } from "@devpit/protocol";
import { writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { DevpitNode } from "../node.ts";
import type { Sessions } from "./sessions.ts";
import type { Tmux } from "./tmux.ts";

type Stream = {
  streamId: string;
  sessionId: string;
  name: string;
  file: string;
  offset: number;
  seq: number;
  timer: ReturnType<typeof setInterval>;
  reading: boolean;
  closed: boolean;
};

export type TerminalsOptions = {
  node: DevpitNode;
  tmux: Tmux;
  sessions: Sessions;
  dir: string;
  logger?: Logger;
  /** Largest pane chunk sent in one terminal.output, in bytes. */
  chunkBytes?: number;
  /** Past this many bytes of pane output a stream closes; the web opens a new one (default 64 MiB). */
  maxStreamBytes?: number;
  pollMs?: number;
};

/** Live pane streams for the web (N3.6): only for sessions this node started. */
export class Terminals {
  private streams = new Map<string, Stream>();
  private readonly log: Logger;

  constructor(private readonly options: TerminalsOptions) {
    this.log = options.logger ?? silentLogger;
    const { node } = options;
    node.on("terminal.open", (m) => this.open(m));
    node.on("terminal.input", async (m) => {
      const stream = this.streams.get(m.streamId);
      if (!stream) {
        node.sendError(
          { code: "unknown_stream", message: "No open terminal stream with that id." },
          m.id,
          m.streamId,
        );
        return;
      }
      const bytes = Buffer.from(m.data, "base64");
      await options.tmux.bytes(stream.name, bytes.subarray(0, 12_288));
    });
    node.on("terminal.resize", async (m) => {
      const stream = this.streams.get(m.streamId);
      if (stream) await options.tmux.resize(stream.name, m.cols, m.rows);
    });
    node.on("terminal.close", (m) => this.close(m.streamId, "closed"));
    const previous = options.sessions.onEnded;
    options.sessions.onEnded = (sessionId) => {
      previous?.(sessionId);
      for (const stream of [...this.streams.values()]) {
        if (stream.sessionId === sessionId)
          this.close(stream.streamId, "session_ended").catch(() => {});
      }
    };
  }

  private output(stream: Stream, bytes: Uint8Array): void {
    const size = this.options.chunkBytes ?? 16_384;
    for (let i = 0; i < bytes.length; i += size) {
      if (stream.closed) return;
      this.options.node.send({
        v: PROTOCOL_MAJOR,
        type: "terminal.output",
        streamId: stream.streamId,
        seq: stream.seq++,
        data: Buffer.from(bytes.subarray(i, i + size)).toString("base64"),
      });
    }
  }

  async open(message: TerminalOpen): Promise<void> {
    const { node, tmux, sessions } = this.options;
    const name = sessions.tmuxName(message.sessionId);
    if (!name) {
      node.sendError(
        { code: "unknown_session", message: "No such session on this node." },
        message.id,
        message.streamId,
      );
      return;
    }
    if (this.streams.has(message.streamId)) return;
    for (const other of [...this.streams.values()]) {
      if (other.sessionId === message.sessionId) await this.close(other.streamId, "closed");
    }
    if (message.cols && message.rows) await tmux.resize(name, message.cols, message.rows);
    const file = join(this.options.dir, `term-${message.streamId}.out`);
    await writePrivateFile(file, "");
    const stream: Stream = {
      streamId: message.streamId,
      sessionId: message.sessionId,
      name,
      file,
      offset: 0,
      seq: 0,
      reading: false,
      closed: false,
      timer: setInterval(() => this.read(stream), this.options.pollMs ?? 50),
    };
    this.streams.set(message.streamId, stream);
    const snapshot = (await tmux.capture(name, 200, true)).join("\r\n");
    this.output(stream, new TextEncoder().encode(`\x1b[2J\x1b[H${snapshot}`));
    await tmux.pipeToFile(name, file);
  }

  private async read(stream: Stream): Promise<void> {
    if (stream.reading || stream.closed) return;
    stream.reading = true;
    try {
      const size = (await stat(stream.file)).size;
      if (size <= stream.offset) return;
      // The pane's output file only grows while the stream is open: it is bounded.
      if (size > (this.options.maxStreamBytes ?? 64 * 1024 * 1024)) {
        this.log.warn("terminal stream reached its size limit; closed", {
          streamId: stream.streamId,
        });
        await this.close(stream.streamId, "error");
        return;
      }
      const handle = await open(stream.file, "r");
      try {
        const length = Math.min(size - stream.offset, 1024 * 1024);
        const buffer = new Uint8Array(length);
        const { bytesRead } = await handle.read(buffer, 0, length, stream.offset);
        stream.offset += bytesRead;
        this.output(stream, buffer.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.log.debug("terminal read failed", { error: (error as Error).message });
    } finally {
      stream.reading = false;
    }
  }

  async close(streamId: string, reason: "closed" | "session_ended" | "error"): Promise<void> {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    stream.closed = true;
    clearInterval(stream.timer);
    this.streams.delete(streamId);
    if (reason !== "session_ended") await this.options.tmux.unpipe(stream.name).catch(() => {});
    await rm(stream.file, { force: true }).catch(() => {});
    this.options.node.send({ v: PROTOCOL_MAJOR, type: "terminal.closed", streamId, reason });
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.streams.keys()]) await this.close(id, "closed");
  }
}
