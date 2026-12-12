import { describe, expect, test } from "bun:test";
import { safeField, safeText } from "../src/web/links.ts";

const SEEN = new Set([
  "https://a.example/x",
  "https://a.example/",
  "https://a.example/b(c)",
  "https://a.example/[1]",
  "www.a.example/x",
]);
const saw = (address: string) => SEEN.has(address);

describe("a field", () => {
  test("keeps an address that was given, and any other words", () => {
    for (const value of [
      "https://a.example/x",
      "https://a.example/b(c)",
      "https://a.example/[1]",
      "Two rivers & a lake: 3 < 4, C:\\work, a_b",
      "Data: 2026-12-11",
      "Arquivo: file",
      "JavaScript : ce qui change",
      "https: what it is",
      "",
    ])
      expect(safeField(value, saw)).toBe(value);
    expect(safeField(" https://a.example/x \n", saw)).toBe("https://a.example/x");
    expect(safeField("https://a.example/x.", saw)).toBe("https://a.example/x");
    expect(safeField("From https://a.example/x, today", saw)).toBe(
      "From https://a.example/x, today",
    );
    expect(safeField("R&amp;D", saw)).toBe("R&D");
  });

  test("a headline about JavaScript is read as one, and runs nowhere", () => {
    for (const given of [undefined, saw]) {
      expect(safeField("JavaScript: what changed", given)).toBe("JavaScript : what changed");
      expect(safeField("javascript: alert(document.domain)", given)).toBe(
        "javascript : alert(document.domain)",
      );
    }
  });

  test("abuse case: nothing of what a browser would run, on the web or not", () => {
    for (const value of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1) and more",
      "java\nscript:alert(1, 2)",
      "java\nscript: alert(1, 2)",
      "\u0001javascript:alert(1)",
      "&#106;avascript:alert(1)",
      "javascript&#58;alert(1)",
      "vbscript:x",
      "data:text/html,<script>alert(1)</script>",
      "data: text/html,<b>x",
      "data:;base64,aGk=",
      "file:///etc/passwd",
      "blob:https://a.example/x",
      "view-source:https://a.example/x",
      "//evil.example/x",
      "\\\\evil.example\\x",
      "/\\evil.example",
    ])
      for (const given of [undefined, saw]) expect(safeField(value, given)).toBe("");
  });

  test("abuse case: no address with more than was given in it", () => {
    for (const value of [
      "https://evil.example/?me=someone",
      "https://[2606:4700:4700::1111]/?me=someone",
      "https://a.example[@evil.example/?me=someone",
      "https://a.example@evil.example/someone",
      "ht\ntps://evil.example/someone",
      "https:evil.example/someone",
      "https:/evil.example/someone",
      "https:\\\\evil.example\\someone",
      "www.evil.example/someone",
    ])
      expect(safeField(value, saw)).toBe("");
    // Read as one address by a browser, which takes blanks and line breaks for part of it.
    for (const value of ["https://a.example/ someone", "https://a.example/\nsomeone"])
      expect(safeField(value, saw)).toBe("https://a.example/");
  });
});

describe("a text", () => {
  test("keeps the addresses that were given, in brackets or at the end of a sentence too", () => {
    for (const value of [
      "See https://a.example/x.",
      "(https://a.example/x), then [this](https://a.example/b(c)).",
      "Line one\n\n- https://a.example/x\n- www.a.example/x",
    ])
      expect(safeText(value, saw)).toBe(value);
    expect(safeText("[https://a.example/x](https://a.example/x)", saw)).toBe(
      "[https://a.example/x ](https://a.example/x)",
    );
  });

  test("abuse case: no way of writing another one is left", () => {
    for (const value of [
      "[x](https://evil.example/?me=someone)",
      "[https://a.example/x](https://evil.example/someone)",
      "[x](<https://a.example/ someone>)",
      "[x](https\\://evil.example/someone)",
      "https://a.example/x[@evil.example/someone",
      "_www.evil.example/someone_",
      "[x](https:evil.example/someone)",
      "![](https://evil.example/someone.png)",
      'https://a.example/"https://evil.example/someone',
    ]) {
      const left = safeText(value, saw);
      const reads = /(?:https?\\?:|www\.)\S*someone|<https?:[^>]*someone/;
      expect(`${value} > ${reads.test(left)}`).toBe(`${value} > false`);
    }
    for (const value of [
      "[x](javascript:alert(1))",
      "a data:text/html,x b",
      "[x](<javascript: alert(1)>)",
    ])
      expect(/\]\(<?\s*javascript: |javascript:\S|data:text/.test(`${safeText(value, saw)}`)).toBe(
        value.includes("<"),
      );
  });

  test("abuse case: a character written as a reference is none any more", () => {
    for (const value of [
      "[x](https&colon;//evil.example/someone)",
      "[x](https&amp;colon;//evil.example/someone)",
      "[x](https&#0000000058;//evil.example/someone)",
      "[x](https&amp;#58;//evil.example/someone)",
    ])
      for (const given of [undefined, saw])
        expect(safeText(value, given)).not.toMatch(/&#?\w+;|s:/);
  });

  test("abuse case: none made to be slow is", () => {
    const from = performance.now();
    for (const value of [
      "https".repeat(400),
      `https://evil.example/${"/".repeat(900)}a"${"_".repeat(900)}`,
      "https://a.example/x[".repeat(100),
      "<".repeat(2000),
      `${"< ".repeat(1000)}`,
      `data:${" ".repeat(1990)}`,
      "&#38;".repeat(400),
      "\\:www".repeat(400),
    ]) {
      safeField(value, saw);
      safeText(value, saw);
    }
    expect(performance.now() - from).toBeLessThan(500);
  });
});
