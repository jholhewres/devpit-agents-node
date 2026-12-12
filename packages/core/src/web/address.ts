import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

/** What no page of the web is at: this computer, private and link-local networks, and ranges kept for other uses. */
const CLOSED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  CLOSED.addSubnet(net, bits, "ipv4");
// In what is open of IPv6: Teredo and its like, documentation, 6to4, which carries an IPv4 address.
for (const [net, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  CLOSED.addSubnet(net, bits, "ipv6");

/** The only IPv6 addresses given out for the internet. */
const OPEN6 = new BlockList();
OPEN6.addSubnet("2000::", 3, "ipv6");
/** IPv6 addresses that stand for the IPv4 one in their last 32 bits. */
const CARRY4 = new BlockList();
CARRY4.addSubnet("::ffff:0:0", 96, "ipv6");
CARRY4.addSubnet("64:ff9b::", 96, "ipv6");

/** The IPv4 address in the last 32 bits of an IPv6 one. */
function carried(address: string): string {
  // As a URL writes it: no dotted end, and at most one `::`.
  const written = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [head = "", tail] = written.split("::");
  const groups = (part: string) => (part ? part.split(":") : []);
  const all =
    tail === undefined
      ? groups(head)
      : [
          ...groups(head),
          ...Array(8 - groups(head).length - groups(tail).length).fill("0"),
          ...groups(tail),
        ];
  const [high, low] = all.slice(-2).map((group) => Number.parseInt(group, 16)) as [number, number];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/** The networks this computer is on, also when their addresses are public ones. */
function ownNetworks(): BlockList {
  const own = new BlockList();
  for (const { address, cidr, family } of Object.values(networkInterfaces()).flatMap(
    (i) => i ?? [],
  ))
    own.addSubnet(
      address.replace(/%.*$/, ""),
      Number(cidr?.split("/")[1] ?? (family === "IPv6" ? 128 : 32)),
      family === "IPv6" ? "ipv6" : "ipv4",
    );
  return own;
}

/**
 * Whether an address is one of the internet's and of no network this computer
 * is on. Anything else, or that is no address at all, is not.
 */
export function isPublicAddress(address: string, own = ownNetworks()): boolean {
  const version = isIP(address);
  if (version === 0 || address.includes("%")) return false;
  if (version === 4) return !CLOSED.check(address, "ipv4") && !own.check(address, "ipv4");
  if (CARRY4.check(address, "ipv6")) return isPublicAddress(carried(address), own);
  return (
    OPEN6.check(address, "ipv6") && !CLOSED.check(address, "ipv6") && !own.check(address, "ipv6")
  );
}
