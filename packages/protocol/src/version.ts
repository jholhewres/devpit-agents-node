import { PROTOCOL_VERSION } from "./envelope.ts";

export type Version = { major: number; minor: number };

export function parseVersion(version: string): Version | null {
  const match = /^(\d{1,3})\.(\d{1,3})$/.exec(version);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/**
 * Whether a peer speaking `peer` can talk to one speaking `own`: the same major,
 * and a minor no older than the previous one. Anything else is answered `outdated`.
 */
export function isCompatible(peer: string, own: string = PROTOCOL_VERSION): boolean {
  const a = parseVersion(peer);
  const b = parseVersion(own);
  if (!a || !b) return false;
  return a.major === b.major && a.minor >= b.minor - 1;
}
