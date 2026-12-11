import { describe, expect, test } from "bun:test";
import { grantResponse, label, webUrl } from "../../src/index.ts";
import fixtures from "../fixtures/pairing.json";

const grant = (verificationUri: string) => ({ ...fixtures.grantResponse, verificationUri });

describe("review findings on run 20261211T043410Z", () => {
  test("an unparseable verification URL is refused, never thrown", () => {
    expect(grantResponse.safeParse(grant("https://agents.devpit.app/pair")).success).toBe(true);
    for (const bad of ["not a url", "", "http://", "https://[::1", "javascript:alert(1)"]) {
      expect(() => grantResponse.safeParse(grant(bad))).not.toThrow();
      expect(grantResponse.safeParse(grant(bad)).success).toBe(false);
      expect(webUrl.safeParse(bad).success).toBe(false);
    }
  });

  test("a verification URL over 2048 characters is refused", () => {
    expect(webUrl.safeParse(`https://agents.devpit.app/${"a".repeat(2100)}`).success).toBe(false);
    expect(webUrl.safeParse("https://agents.devpit.app/pair").success).toBe(true);
  });

  test("labels refuse line/paragraph separators, zero-width, BOM and tag characters", () => {
    for (const c of ["\u2028", "\u2029", "\u200b", "\u2060", "\ufeff", "\u{e0041}"]) {
      expect(label(64).safeParse(`studio${c}laptop`).success).toBe(false);
    }
    expect(label(64).safeParse("Est\u00fadio \u2014 laptop \u2615").success).toBe(true);
  });

  test("labels keep ZWNJ and ZWJ, which scripts and emoji sequences need", () => {
    expect(label(64).safeParse("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645").success).toBe(
      true,
    );
    expect(label(64).safeParse("team \u{1f468}\u200d\u{1f4bb}").success).toBe(true);
  });
});
