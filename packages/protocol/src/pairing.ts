import { z } from "zod";
import { entityId, label, protocolVersion, webUrl } from "./envelope.ts";
import { nodeArch, nodeOs } from "./handshake.ts";

/**
 * Pairing is a device grant (ADR-0011), over HTTPS JSON, before any WebSocket:
 * the node asks for a grant, shows the user code and verification URL, the
 * operator approves the code in the web, and the node polls with its secret
 * until it receives a node token. Device keys are never taken from this
 * answer: enrolling a device on a node is a separate flow verified on the node.
 */
export const PAIRING_PATHS = {
  grants: "/api/node/grants",
  poll: "/api/node/grants/poll",
  /** The node gives up its own token (its Bearer, an empty body): 204, or 401 when it was already refused. */
  revoke: "/api/node/revoke",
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
  name: z.string().trim().pipe(label(64)).pipe(z.string().min(1)),
  os: nodeOs,
  arch: nodeArch,
  version: label(64).pipe(z.string().min(1)),
});

export const grantResponse = z.object({
  grantId: entityId,
  userCode,
  verificationUri: webUrl,
  verificationUriComplete: webUrl.optional(),
  pollSecret,
  interval,
  expiresIn: z.number().int().min(30).max(3600),
});

/** POST {cloud}/api/node/grants/poll */
export const pollRequest = z.object({
  grantId: entityId,
  pollSecret,
});

export const pollResponse = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("slow_down"), interval }),
  z.object({
    status: z.literal("approved"),
    nodeId: entityId,
    accountId: entityId,
    token: z.string().regex(/^[A-Za-z0-9_.-]{32,512}$/),
  }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
]);

/** Body of any non-2xx pairing answer. */
export const httpError = z.object({ error: label(200) });

export type GrantRequest = z.infer<typeof grantRequest>;
export type GrantResponse = z.infer<typeof grantResponse>;
export type PollRequest = z.infer<typeof pollRequest>;
export type PollResponse = z.infer<typeof pollResponse>;
