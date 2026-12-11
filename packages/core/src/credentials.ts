import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { entityId } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";
import type { NodePaths } from "./paths.ts";

export const credentials = z.object({
  nodeId: entityId,
  accountId: entityId,
  token: z.string().min(32).max(512),
  cloud: z.string(),
  pairedAt: z.string(),
});
export type Credentials = z.infer<typeof credentials>;

export async function loadCredentials(paths: NodePaths): Promise<Credentials | undefined> {
  const data = await readJson(paths.credentials);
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

export async function hasNodeKey(paths: NodePaths): Promise<boolean> {
  try {
    await readFile(paths.privateKey);
    return true;
  } catch {
    return false;
  }
}
