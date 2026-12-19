import { z } from "zod";
import { approvalKey } from "./approvals.ts";
import { entityId, label, message, protocolVersion } from "./envelope.ts";

export const nodeOs = z.enum(["linux", "darwin", "windows"]);
export const nodeArch = z.enum(["x64", "arm64"]);

const capabilities = z.array(z.string().regex(/^[a-z0-9_.-]{1,64}$/)).max(64);

/**
 * Node → cloud, first message on a connection. The node token travels in the
 * upgrade request's `Authorization: Bearer` header, never in a message.
 */
export const hello = message("hello", {
  protocol: protocolVersion,
  node: z.object({
    version: label(64).pipe(z.string().min(1)),
    os: nodeOs,
    arch: nodeArch,
  }),
  capabilities,
});

/** Cloud → node: the connection is accepted. */
export const welcome = message("welcome", {
  nodeId: entityId,
  accountId: entityId,
  heartbeatSec: z.number().int().min(5).max(300),
  /**
   * Since 1.2: the keys the cloud signs approvals with; the node keeps to the
   * first it is given. An empty list withdraws them all; without the field
   * nothing changes.
   */
  approvalKeys: z.array(approvalKey).max(4).optional(),
  /**
   * Since 1.2: the public IP address the cloud sees this connection come from.
   * The node opens no page there for a NanoBot: it is the operator's own router's.
   */
  address: z.union([z.ipv4(), z.ipv6()]).optional(),
  /** Since 1.2: what this cloud understands beyond 1.1, as the node's own in hello: `queue`. */
  capabilities: capabilities.optional(),
});

export const refusedReason = z.enum(["invalid_token", "revoked", "outdated", "replaced"]);

/** Cloud → node: the connection is refused; the cloud closes it after sending this. */
export const refused = message("refused", {
  reason: refusedReason,
  message: label(500).optional(),
});

/** Cloud → node keepalive; the node answers `pong` with `re` set to the ping's `id`. */
export const ping = message("ping", {});
export const pong = message("pong", {});

export type Hello = z.infer<typeof hello>;
export type Welcome = z.infer<typeof welcome>;
export type Refused = z.infer<typeof refused>;
export type RefusedReason = z.infer<typeof refusedReason>;
export type Ping = z.infer<typeof ping>;
export type Pong = z.infer<typeof pong>;
