import { generateKeyPairSync } from "node:crypto";
import { entityId } from "@devpit/protocol";
import { z } from "zod";
import { cloudEndpoint } from "./config.ts";
import { readJson, writePrivateFile } from "./files.ts";
import type { NodePaths } from "./paths.ts";

export const credentials = z.object({
  nodeId: entityId,
  accountId: entityId,
  /** As the pairing answer gives it: safe in an Authorization header. */
  token: z.string().regex(/^[A-Za-z0-9_.-]{32,512}$/),
  /** A cloud pairing accepts: encrypted, or plain only to a loopback host. */
  cloud: z
    .string()
    .max(2048)
    .refine(
      (url) => {
        try {
          return cloudEndpoint(url).ws === url;
        } catch {
          return false;
        }
      },
      { message: "not a cloud URL pairing would store" },
    ),
  pairedAt: z.string().max(64),
});
export type Credentials = z.infer<typeof credentials>;

/** The stored pairing. `exposed` is told when other accounts could read it until now. */
export async function loadCredentials(
  paths: NodePaths,
  exposed: (path: string) => void = () => {},
): Promise<Credentials | undefined> {
  const data = await readJson(paths.credentials, exposed);
  if (data === undefined) return undefined;
  const parsed = credentials.safeParse(data);
  if (!parsed.success) throw new Error(`Invalid credentials file at ${paths.credentials}`);
  return parsed.data;
}

export async function saveCredentials(paths: NodePaths, value: Credentials): Promise<void> {
  await writePrivateFile(
    paths.credentials,
    `${JSON.stringify(credentials.parse(value), null, 2)}\n`,
  );
}

export type NodeKey = { publicKey: string; privateKeyPem: string };

/** A new Ed25519 key pair; the public key is the raw 32 bytes as base64url. */
export function generateNodeKey(): NodeKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  if (!jwk.x) throw new Error("Ed25519 key without x");
  return {
    publicKey: jwk.x,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

export async function saveNodeKey(paths: NodePaths, key: NodeKey): Promise<void> {
  await writePrivateFile(paths.privateKey, key.privateKeyPem);
}
