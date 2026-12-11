import { z } from "zod";
import { entityId, protocolVersion } from "./envelope.ts";
import { nodeArch, nodeOs } from "./handshake.ts";

/**
 * Pairing is a device grant (ADR-0011), over HTTPS JSON, before any WebSocket:
 * the node asks for a grant, shows the user code and verification URL, the
 * operator approves the code in the web, and the node polls with its secret
 * until it receives a node token.
 */
export const PAIRING_PATHS = {
  grants: "/api/node/grants",
  poll: "/api/node/grants/poll",
} as const;

/** Path of the node WebSocket on the cloud. */
export const NODE_WS_PATH = "/node";

/** Same alphabet as devpit.app device grants: no 0/O, no 1/I/L. */
export const userCode = z.string().regex(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);

/** An Ed25519 public key, raw 32 bytes, base64url without padding. */
export const nodePublicKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const pollSecret = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/);
const interval = z.number().int().min(1).max(60);

/** POST {cloud}/api/node/grants */
export const grantRequest = z.object({
  protocol: protocolVersion,
  publicKey: nodePublicKey,
  name: z.string().trim().min(1).max(64),
  os: nodeOs,
  arch: nodeArch,
  version: z.string().min(1).max(64),
});

export const grantResponse = z.object({
  grantId: entityId,
  userCode,
  verificationUri: z.url({ protocol: /^https?$/ }),
  verificationUriComplete: z.url({ protocol: /^https?$/ }).optional(),
  pollSecret,
  interval,
  expiresIn: z.number().int().min(30).max(3600),
});

/** POST {cloud}/api/node/grants/poll */
export const pollRequest = z.object({
  grantId: entityId,
  pollSecret,
});

/** A device's public key, used later to verify signed allow-lists and approvals. */
export const deviceKey = z.object({
  deviceId: entityId,
  alg: z.enum(["ES256", "EdDSA", "RS256"]),
  publicKey: z.string().min(1).max(2048),
});

export const pollResponse = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("slow_down"), interval }),
  z.object({
    status: z.literal("approved"),
    nodeId: entityId,
    accountId: entityId,
    token: z.string().regex(/^[A-Za-z0-9_.-]{32,512}$/),
    devices: z.array(deviceKey).max(32),
  }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
]);

/** Body of any non-2xx pairing answer. */
export const httpError = z.object({ error: z.string().max(200) });

export type GrantRequest = z.infer<typeof grantRequest>;
export type GrantResponse = z.infer<typeof grantResponse>;
export type PollRequest = z.infer<typeof pollRequest>;
export type PollResponse = z.infer<typeof pollResponse>;
export type DeviceKey = z.infer<typeof deviceKey>;
