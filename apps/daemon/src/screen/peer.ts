import { readFile } from "node:fs/promises";

const ESTABLISHED = "01";
const hexPort = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
/** 127.0.0.1 as the kernel's tables write it, alone and mapped into IPv6. */
const LOOPBACK = ["0100007F", "0000000000000000FFFF00000100007F"];

/** The account in a socket table's row for the client's side of a loopback connection. */
export function uidInTable(table: string, client: number, server: number): number | undefined {
  for (const line of table.split("\n")) {
    const [, local = "", remote = "", state, , , , uid] = line.trim().split(/\s+/);
    if (state !== ESTABLISHED) continue;
    if (!LOOPBACK.some((ip) => local === `${ip}:${hexPort(client)}`)) continue;
    if (!LOOPBACK.some((ip) => remote === `${ip}:${hexPort(server)}`)) continue;
    return uid !== undefined && /^\d+$/.test(uid) ? Number(uid) : undefined;
  }
  return undefined;
}

/** Which account opened a connection to a loopback port, as Linux knows it. */
export async function peerUid(client: number, server: number): Promise<number | undefined> {
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const uid = uidInTable(await readFile(file, "utf8").catch(() => ""), client, server);
    if (uid !== undefined) return uid;
  }
  return undefined;
}
