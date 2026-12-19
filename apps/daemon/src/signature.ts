import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * The keys a release may be signed with, as `ssh-keygen` writes a public one.
 * install/node.sh has the same: a release signed with another is refused.
 */
const RELEASE_KEYS = [
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILNhISUGST8byyLtMymDZe6JISqBnKSUMiOVv8vZ9Nyv",
  // The reserve, for when the first is lost or leaks (docs/releasing.md).
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIJixLeJk4vwVOhe4LvIMn9OL9LhGfyqJKM8WAkPgq0M",
];

/** Set by a test build that takes releases signed with a key of its own (`build.ts --keys`). */
declare const BUILD_RELEASE_KEYS: string | undefined;

export const TRUSTED_KEYS: readonly string[] =
  typeof BUILD_RELEASE_KEYS === "string" ? BUILD_RELEASE_KEYS.split(",") : RELEASE_KEYS;

/** What each signature is for, so that one is never taken for the other. */
export const RELEASE = "devpit-node-release";
export const ROLLOUT = "devpit-node-rollout";

const MAGIC = Buffer.from("SSHSIG");
const KEY_TYPE = "ssh-ed25519";

const field = (value: string | Buffer): Buffer => {
  const bytes = Buffer.from(value as string);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size, bytes]);
};

/** Reads a blob's fields, each after its own length; throws past its end. */
function reader(blob: Buffer) {
  let at = 0;
  const take = (size: number): Buffer => {
    if (at + size > blob.length) throw new Error("cut short");
    at += size;
    return blob.subarray(at - size, at);
  };
  return {
    take,
    number: () => take(4).readUInt32BE(),
    field: () => take(take(4).readUInt32BE()),
    ended: () => at === blob.length,
  };
}

/** The 32 bytes of an Ed25519 key in its blob; throws for any other kind. */
function ed25519(blob: Buffer): Buffer {
  const read = reader(blob);
  const type = read.field().toString();
  const raw = read.field();
  if (type !== KEY_TYPE || raw.length !== 32 || !read.ended()) throw new Error("not ed25519");
  return raw;
}

/**
 * Whether `armored` is one of the keys' signature over `data` for this purpose:
 * what `ssh-keygen -Y sign -n PURPOSE` writes and `-Y verify` checks, the one
 * tool the installer finds on Linux and macOS alike.
 */
export function signedFor(
  purpose: string,
  data: Uint8Array,
  armored: string,
  keys: readonly string[] = TRUSTED_KEYS,
): boolean {
  try {
    const body =
      /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----\s*$/.exec(
        armored,
      )?.[1];
    if (!body) return false;
    const read = reader(Buffer.from(body, "base64"));
    if (!read.take(MAGIC.length).equals(MAGIC) || read.number() !== 1) return false;
    const key = read.field();
    const namespace = read.field().toString();
    const reserved = read.field();
    const hash = read.field().toString();
    const signature = reader(read.field());
    if (!read.ended() || namespace !== purpose) return false;
    if (hash !== "sha512" && hash !== "sha256") return false;
    if (!keys.some((trusted) => Buffer.from(trusted.split(" ")[1] ?? "", "base64").equals(key)))
      return false;
    if (signature.field().toString() !== KEY_TYPE) return false;
    const said = signature.field();
    const digest = createHash(hash).update(data).digest();
    const signed = Buffer.concat([MAGIC, ...[namespace, reserved, hash, digest].map(field)]);
    const x = ed25519(key).toString("base64url");
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    return signature.ended() && verify(null, signed, publicKey, said);
  } catch {
    return false;
  }
}
