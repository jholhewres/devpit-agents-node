import { describe, expect, test } from "bun:test";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { isPublicAddress, ownNetworks, withoutEnd } from "../src/web/address.ts";

const none = new BlockList();

describe("addresses a page may be at", () => {
  test("those of the internet", () => {
    for (const address of [
      "1.1.1.1",
      "8.8.8.8",
      "172.15.0.1",
      "172.32.0.1",
      "100.63.0.1",
      "192.0.3.1",
      "198.17.0.1",
      "223.255.255.1",
      "2606:4700::1111",
      "2a00:1450::1",
      "64:ff9b::808:808",
      "::ffff:8.8.8.8",
    ])
      expect(`${address} ${isPublicAddress(address, none)}`).toBe(`${address} true`);
  });

  test("abuse case: none of this computer, of a private network or kept for another use", () => {
    for (const address of [
      ...[
        "127.0.0.1",
        "127.255.0.9",
        "0.0.0.0",
        "0.1.2.3",
        "10.1.2.3",
        "172.16.0.1",
        "172.31.255.255",
      ],
      ...["192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.1.1", "192.0.0.1", "192.0.2.1"],
      ...["198.18.0.1", "198.19.1.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1"],
      ...[
        "255.255.255.255",
        "::",
        "::1",
        "fe80::1",
        "fc00::1",
        "fd12:3456::1",
        "ff02::1",
        "fec0::1",
      ],
      // The same ones inside an IPv6 address.
      ...[
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:192.168.0.1",
        "::ffff:a9fe:a9fe",
        "::127.0.0.1",
      ],
      ...[
        "64:ff9b::7f00:1",
        "64:ff9b::10.0.0.1",
        // What a machine of Azure's asks its host at.
        "168.63.129.16",
        "64:ff9b:1::1",
        "2002:7f00:1::1",
        "2002:c0a8:101::1",
      ],
      ...[
        "2001::1",
        "2001:0:7f00:1::",
        "2001:db8::1",
        "3fff::1",
        "100::1",
        "4000::1",
        "fe80::1%lo",
      ],
      ...["", "localhost", "1.1.1", "1.1.1.1:80", "[::1]"],
    ])
      expect(`${address} ${isPublicAddress(address, none)}`).toBe(`${address} false`);
  });

  test("abuse case: none of a network this computer is on, though its addresses are public", () => {
    const own = new BlockList();
    own.addSubnet("203.1.2.9", 24, "ipv4");
    own.addSubnet("2a00:1450:1:2::9", 64, "ipv6");
    for (const address of ["203.1.2.9", "203.1.2.1", "2a00:1450:1:2::1", "::ffff:203.1.2.1"])
      expect(isPublicAddress(address, own)).toBe(false);
    for (const address of ["203.1.3.1", "2a00:1450:1:3::1"])
      expect(isPublicAddress(address, own)).toBe(true);
    for (const { address } of Object.values(networkInterfaces()).flatMap((i) => i ?? []))
      expect(isPublicAddress(address.replace(/%.*$/, ""))).toBe(false);
  });

  test("abuse case: nor the one the internet sees it at, its router's", () => {
    expect(isPublicAddress("203.1.2.9", ownNetworks("203.1.2.9"))).toBe(false);
    expect(isPublicAddress("::ffff:203.1.2.9", ownNetworks("203.1.2.9"))).toBe(false);
    expect(isPublicAddress("203.1.2.10", ownNetworks("203.1.2.9"))).toBe(true);
    // One of IPv4 as a server that hears both writes it.
    for (const written of ["::ffff:203.1.2.9", "::ffff:cb01:209"]) {
      expect(isPublicAddress("203.1.2.9", ownNetworks(written))).toBe(false);
      expect(isPublicAddress("1.1.1.1", ownNetworks(written))).toBe(true);
    }
    const six = ownNetworks("2a00:1450:1:2::9");
    expect(isPublicAddress("2a00:1450:1:ffff::1", six)).toBe(false);
    expect(isPublicAddress("2a00:1450:2::1", six)).toBe(true);
    for (const wrong of [undefined, "", "a name", "fe80::1%eth0"])
      expect(isPublicAddress("203.1.2.9", ownNetworks(wrong))).toBe(true);
  });

  /** The interfaces of a computer as the system lists them, from `address/bits`. */
  const computer = (...nets: [cidr: string, internal?: boolean][]) => ({
    any: nets.map(([cidr, internal = false]) => {
      const [address = ""] = cidr.split("/");
      const family = isIP(address) === 6 ? ("IPv6" as const) : ("IPv4" as const);
      const netmask = family === "IPv6" ? "ffff:ffff:ffff:ffff::" : "255.255.255.0";
      return { address, netmask, family, mac: "00:00:00:00:00:00", internal, cidr, scopeid: 0 };
    }),
  });
  const internet = ["1.1.1.1", "203.1.2.10", "::ffff:8.8.8.8", "2606:4700::1111"];

  test("abuse case: no address of this computer makes the whole IPv4 internet its own", () => {
    // Its IPv6 loopback is on most computers; a /48 around it holds every IPv4 address.
    const loopback = computer(["127.0.0.1/8", true], ["::1/128", true]);
    // Nor addresses no page is at, though a system names them outside its loopback.
    const odd = computer(
      ["::/128"],
      ["::2/128"],
      ["fe80::1/64"],
      ["fd00::1/64"],
      ["::ffff:0:1/96"],
    );
    for (const interfaces of [loopback, odd])
      for (const address of internet)
        expect({
          address,
          public: isPublicAddress(address, ownNetworks(undefined, interfaces)),
        }).toEqual({ address, public: true });
    // Nor the address the cloud says it sees the node at.
    for (const outside of ["::", "::1", "::2", "fe80::1", "fd00::1"])
      for (const address of internet)
        expect({
          outside,
          address,
          public: isPublicAddress(address, ownNetworks(outside, {})),
        }).toEqual({ outside, address, public: true });
  });

  test("a public IPv6 network holds its own site and not the IPv4 internet", () => {
    const own = ownNetworks(undefined, computer(["2804:5b68:c07f:6800::5/64"], ["192.168.1.9/24"]));
    for (const address of internet) expect(isPublicAddress(address, own)).toBe(true);
    // The site an operator is given, of which this computer sees a part.
    for (const address of ["2804:5b68:c07f:6800::9", "2804:5b68:c07f:6801::1", "192.168.1.1"])
      expect(isPublicAddress(address, own)).toBe(false);
    expect(isPublicAddress("2804:5b68:c07e::1", own)).toBe(true);
    // A public address on the loopback leads to this computer too.
    const lo = ownNetworks(
      undefined,
      computer(["127.0.0.1/8", true], ["54.232.1.9/32", true], ["2a00:1450:1:2::9/128", true]),
    );
    for (const address of ["54.232.1.9", "::ffff:54.232.1.9", "2a00:1450:1:2::9"])
      expect(isPublicAddress(address, lo)).toBe(false);
    for (const address of internet) expect(isPublicAddress(address, lo)).toBe(true);
  });

  test("what a sentence adds to an address is not part of it, however long", () => {
    expect(withoutEnd("https://a.example/b).")).toBe("https://a.example/b");
    expect(withoutEnd("https://a.example/b(c)d")).toBe("https://a.example/b(c)d");
    const from = performance.now();
    withoutEnd(`https://a.example/${"_".repeat(200_000)}a${"_".repeat(200_000)}`);
    expect(performance.now() - from).toBeLessThan(200);
  });
});
