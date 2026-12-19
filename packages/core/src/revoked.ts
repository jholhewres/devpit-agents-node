import { readJson, writePrivateFile } from "./files.ts";
import type { NodePaths } from "./paths.ts";

/** Names a pairing by its token, which the file never holds. */
const nameOf = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");

/** Writes down that the cloud revoked the pairing `token` is of. */
export function markRevoked(paths: NodePaths, token: string): Promise<void> {
  return writePrivateFile(paths.revoked, `${JSON.stringify({ token: nameOf(token) })}\n`);
}

/** Whether it did. Another pairing has another token, and is not. */
export async function isRevoked(paths: NodePaths, token: string): Promise<boolean> {
  // One that cannot be read says nothing: the cloud says it again.
  const held = await readJson(paths.revoked).catch(() => undefined);
  return Object(held).token === nameOf(token);
}
