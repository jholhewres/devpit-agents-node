import { z } from "zod";
import { actionAsk, actionDrop, actionState } from "./actions.ts";
import { approvalAnswer, approvalGrantMessage, approvalRequest } from "./approvals.ts";
import { fileQuery, fileState, turnFile, turnImage } from "./chat-files.ts";
import { agentsKept, agentsRemoved } from "./cleanup.ts";
import { issuesOf, MAX_MESSAGE_BYTES, type ParseIssue, PROTOCOL_MAJOR } from "./envelope.ts";
import { foldersFound, foldersQuery } from "./folders.ts";
import { hello, ping, pong, refused, welcome } from "./handshake.ts";
import {
  errorMessage,
  folderSeen,
  mcpState,
  personLeft,
  repoQuery,
  repoState,
  sessionAnswer,
  sessionDeliverNow,
  sessionEnded,
  sessionFormAnswer,
  sessionScreen,
  sessionSend,
  sessionStart,
  sessionState,
  sessionStop,
  settingsState,
  terminalClose,
  terminalClosed,
  terminalInput,
  terminalOpen,
  terminalOutput,
  terminalResize,
  toolCall,
  toolResult,
  turnCancel,
  turnDone,
  turnEventMessage,
  turnStart,
  turnWithdraw,
  turnWithdrawn,
} from "./messages.ts";
import { nanobotCancel, nanobotDone, nanobotStart } from "./nanobots.ts";
import { memoryReview, memoryReviewed } from "./reviews.ts";
import {
  specialistCancel,
  specialistCheck,
  specialistChecked,
  specialistDone,
  specialistInstall,
  specialistInstalled,
  specialistProgress,
  specialistStart,
  specialistState,
  specialistWithdraw,
} from "./specialists.ts";
import { memorySummarize, memorySummarized } from "./summaries.ts";

/** Every message the cloud sends a node. */
export const cloudToNode = z.discriminatedUnion("type", [
  welcome,
  refused,
  ping,
  turnStart,
  turnCancel,
  turnWithdraw,
  toolResult,
  sessionStart,
  sessionStop,
  sessionSend,
  sessionDeliverNow,
  sessionAnswer,
  sessionFormAnswer,
  terminalOpen,
  terminalInput,
  terminalResize,
  terminalClose,
  approvalGrantMessage,
  approvalAnswer,
  nanobotStart,
  nanobotCancel,
  repoQuery,
  memorySummarize,
  memoryReview,
  specialistInstall,
  specialistWithdraw,
  specialistCheck,
  specialistStart,
  specialistCancel,
  personLeft,
  agentsRemoved,
  fileQuery,
  turnImage,
  turnFile,
  foldersQuery,
  actionAsk,
  actionDrop,
]);

/** Every message a node sends the cloud. */
export const nodeToCloud = z.discriminatedUnion("type", [
  hello,
  pong,
  settingsState,
  mcpState,
  turnEventMessage,
  turnDone,
  turnWithdrawn,
  toolCall,
  sessionState,
  sessionScreen,
  sessionEnded,
  terminalOutput,
  terminalClosed,
  errorMessage,
  approvalRequest,
  nanobotDone,
  repoState,
  folderSeen,
  memorySummarized,
  memoryReviewed,
  specialistState,
  specialistInstalled,
  specialistChecked,
  specialistProgress,
  specialistDone,
  agentsKept,
  fileState,
  foldersFound,
  actionState,
]);

export type CloudToNode = z.infer<typeof cloudToNode>;
export type NodeToCloud = z.infer<typeof nodeToCloud>;

export type DecodeErrorCode =
  | "too_large"
  | "invalid_json"
  | "not_an_object"
  | "unsupported_version"
  | "unknown_type"
  | "invalid_message";

export type DecodeError = { code: DecodeErrorCode; type?: string; issues?: ParseIssue[] };
export type DecodeResult<M> = { ok: true; message: M } | { ok: false; error: DecodeError };

const encoder = new TextEncoder();

/** UTF-8 size of a raw message; a string longer than the limit returns its length, already enough to refuse it. */
export function wireBytes(raw: string | ArrayBuffer | Uint8Array): number {
  if (typeof raw !== "string") return raw.byteLength;
  if (raw.length > MAX_MESSAGE_BYTES) return raw.length;
  return raw.length * 3 <= MAX_MESSAGE_BYTES ? raw.length : encoder.encode(raw).byteLength;
}

function typesOf(union: z.ZodDiscriminatedUnion): Set<string> {
  return new Set(union.options.map((option) => (option as z.ZodObject).shape.type.value as string));
}

function decoderFor<S extends z.ZodDiscriminatedUnion>(union: S) {
  const known = typesOf(union);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return (raw: string | ArrayBuffer | Uint8Array): DecodeResult<z.output<S>> => {
    if (wireBytes(raw) > MAX_MESSAGE_BYTES) return { ok: false, error: { code: "too_large" } };
    let data: unknown;
    try {
      data = JSON.parse(typeof raw === "string" ? raw : decoder.decode(raw));
    } catch {
      return { ok: false, error: { code: "invalid_json" } };
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return { ok: false, error: { code: "not_an_object" } };
    }
    const record = data as Record<string, unknown>;
    if (record.v !== PROTOCOL_MAJOR) return { ok: false, error: { code: "unsupported_version" } };
    const type = typeof record.type === "string" ? record.type.slice(0, 64) : undefined;
    if (type === undefined || !known.has(type)) {
      // Echo the type only when it has the shape of a type name: never raw peer text.
      const echo = type !== undefined && /^[a-z][a-z0-9_.]{0,63}$/.test(type) ? { type } : {};
      return { ok: false, error: { code: "unknown_type", ...echo } };
    }
    const result = union.safeParse(record);
    if (!result.success) {
      return {
        ok: false,
        error: { code: "invalid_message", type, issues: issuesOf(result.error) },
      };
    }
    return { ok: true, message: result.data };
  };
}

/** Parses a message received by a node. Never throws. */
export const decodeCloudToNode = decoderFor(cloudToNode);
/** Parses a message received by the cloud from a node. Never throws. */
export const decodeNodeToCloud = decoderFor(nodeToCloud);

/** Serialises a message after validating it; throws on a sender bug. */
export function encode(schema: z.ZodType, message: unknown): string {
  return JSON.stringify(schema.parse(message));
}

export const encodeCloudToNode = (message: CloudToNode): string => encode(cloudToNode, message);
export const encodeNodeToCloud = (message: NodeToCloud): string => encode(nodeToCloud, message);
