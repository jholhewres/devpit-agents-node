import { describe, expect, test } from "bun:test";
import { BlockList } from "node:net";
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

  test("what a sentence adds to an address is not part of it, however long", () => {
    expect(withoutEnd("https://a.example/b).")).toBe("https://a.example/b");
    expect(withoutEnd("https://a.example/b(c)d")).toBe("https://a.example/b(c)d");
    const from = performance.now();
    withoutEnd(`https://a.example/${"_".repeat(200_000)}a${"_".repeat(200_000)}`);
    expect(performance.now() - from).toBeLessThan(200);
  });
});
