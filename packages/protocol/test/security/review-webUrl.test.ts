import { describe, expect, test } from "bun:test";
import { grantResponse, label, webUrl } from "../../src/index.ts";

const grant = (verificationUri: string) => ({
  deviceCode: "d".repeat(43),
  userCode: "ABCD-EFGH",
  verificationUri,
  expiresIn: 600,
  interval: 5,
});

describe("review findings on run 20261211T043410Z", () => {
  test("an unparseable verification URL is refused, never thrown", () => {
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
    for (const c of [" ", " ", "​", "‍", "⁠", "﻿", "\u{e0041}"]) {
      expect(label(64).safeParse(`studio${c}laptop`).success).toBe(false);
    }
    expect(label(64).safeParse("Estúdio — laptop ☕").success).toBe(true);
  });
});
