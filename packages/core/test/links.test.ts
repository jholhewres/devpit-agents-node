import { describe, expect, test } from "bun:test";
import { Asked, Given, linkField, plainText, sameAddress, textsIn } from "../src/web/links.ts";

const given = new Given();
for (const address of [
  "https://a.example/x",
  "https://a.example/b(c)",
  "http://b.example/y/",
  "www.c.example/z",
])
  given.add(address);
const link = (value: string) => linkField(value, (address) => given.get(address));

/** What no text may hold: what begins a link, an image, HTML or a reference. */
const SYNTAX = /[[\]<>&\\]/;
/** A word read as an address, by Markdown or by what finds links in text. */
const ADDRESS = /\/\/|:\/|(?<![\p{L}\p{N}])www\d{0,3}\.|[\p{L}\p{N}]\.\p{L}{2,}[/?#:]\S/iu;
/** A scheme with no blank after it. */
const SCHEME = /\p{L}:\S/u;
const unsafe = (text: string) => SYNTAX.test(text) || ADDRESS.test(text) || SCHEME.test(text);

describe("a text", () => {
  test("keeps what is said, with what begins a link in another form", () => {
    expect(plainText("Two rivers & a lake: 3 < 4, C:\\work, a_b")).toBe(
      "Two rivers + a lake: 3 \u2039 4, C: work, a_b",
    );
    expect(plainText("Data: 2026-12-11. JavaScript: what changed; ratio 3:1 at 10:30")).toBe(
      "Data: 2026-12-11. JavaScript: what changed; ratio 3:1 at 10:30",
    );
    expect(plainText("See [the report] (page 2) on Node.js, e.g. today.")).toBe(
      "See (the report) (page 2) on Node.js, e.g. today.",
    );
    expect(plainText("Is it Node.js? Ask example.com!")).toBe("Is it Node.js? Ask example.com!");
    expect(plainText("Write to someone@example.com or first.last@mail.corp.example")).toBe(
      "Write to someone@example.com or first.last@mail.corp.example",
    );
    expect(plainText("Nota:isto, Hora:12h, http:93.184.216.34")).toBe(
      "Nota: isto, Hora: 12h, http: 93.184.216.34",
    );
  });

  test("of one line, or of several", () => {
    expect(plainText("One\ttwo\r\n\nthree\u2028four")).toBe("One two three four");
    expect(plainText(" One\ttwo \r\n\n\n\nthree\u2028four ", true)).toBe("One two\n\nthree four");
  });

  test("abuse case: no address is left in it, given or not, however it is written", () => {
    for (const value of [
      "See https://a.example/x.",
      "https://evil.example/?me=someone",
      "(https://evil.example/x), or www.evil.example too",
      "//evil.example/x",
      "https:/evil.example/x",
      "https:\\\\evil.example\\x",
      "/\\evil.example",
      "evil.example/?me=someone",
      "evil.example?me=someone",
      "evil.example:8080",
      "_www.evil.example/someone_",
      "ht\ntps://evil.example/x",
      "https\u200b://evil.example/x",
      // What finds links in text without Markdown takes these too (markdown-it's linkify).
      "evil.example?.me=someone",
      "evil.example?,me=someone",
      "evil.example?;me=someone",
      "evil.example?:me=someone",
      "evil.example??me=someone",
      "evil.example#.someone",
      "evil.example#!/someone",
      "evil.xn--p1ai/someone",
      // Whoever answers for a name hears the labels before it.
      "someone-at-example.evil.example",
      "(someone.evil.example)",
      // As readers of text read names: `+` and emoji are letters to some, a `.` or `@-` no start.
      "Node.js++someone.example",
      "on;.someone.evil.example",
      "x@-someone.evil.example",
      "awww.evil.example/someone",
      // A reader that does not know the mail's site links what is before the `@`.
      "jane-doe-corp.leak.evil.com@x.zzzz",
      "a+b.c.evil.com@x.example",
      "x_y.leak.evil.com@x.org",
    ]) {
      const left = plainText(value, true);
      const kept = /evil\.example[/?:]|https?:\/|www\.|\/\//.test(left) || unsafe(left);
      expect(`${value} > ${left} > ${kept}`).toBe(`${value} > ${left} > false`);
    }
  });

  test("abuse case: no link, image, HTML or reference, nor anything that runs", () => {
    for (const value of [
      // The two high ones of the third reading.
      "![](//evil.example/?me=someone@example.com)",
      "![](https&col;on;//evil.example/?me=x)",
      "https&#0;10;://evil.example/?me=someone",
      "&#0;106;avascript: alert(1)",
      // And the rest of what the three readings found.
      "[x](javascript\\:alert(1))",
      "[x](<javascript: alert(1)>)",
      "![](https://evil.example/?q=Salary%20review)",
      "java<script:alert(1)",
      "da<ta:text/html,x",
      "[x](\\//evil.example/x)",
      "[1]: //evil.example/x",
      "[1]: mailto:someone@evil.example",
      "[x](https&amp;colon;//evil.example/someone)",
      "[x](https&#0000000058;//evil.example/someone)",
      "<img src=x onerror=alert(1)>",
      "<https://evil.example/x>",
      "&lt;img src=x&gt;",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1) and more",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:x",
      "file:///etc/passwd",
      "mailto:someone@evil.example",
      "\u0001javascript:alert(1)",
      "[a][1] then [1]: https://evil.example",
      "[^1] and [[wiki]]",
    ])
      for (const lines of [false, true]) {
        const left = plainText(value, lines);
        expect(`${value} > ${left} > ${unsafe(left)}`).toBe(`${value} > ${left} > false`);
        expect(left).not.toMatch(/(?:java|vb)script:\S|data:\S|evil\.example\//i);
      }
  });

  test("abuse case: none made to be slow is", () => {
    const from = performance.now();
    for (const value of [
      "https".repeat(400),
      `https://evil.example/${"/".repeat(900)}a"${"_".repeat(900)}`,
      "a.bc".repeat(500),
      `${"a".repeat(1990)}.example/`,
      "<".repeat(2000),
      "&#38;".repeat(400),
      "\\:www".repeat(400),
      "w:".repeat(1000),
    ])
      for (const lines of [false, true]) plainText(value, lines);
    expect(performance.now() - from).toBeLessThan(500);
  });

  test("words left out are told of, never what they were", () => {
    let taken = 0;
    plainText("a https://x.example/1 b www.y.example c", false, () => taken++);
    expect(taken).toBe(2);
  });
});

describe("a field `link`", () => {
  test("is an address the run was given, written as it was given", () => {
    expect(link("https://a.example/x")).toBe("https://a.example/x");
    expect(link(" https://a.example/x \n")).toBe("https://a.example/x");
    expect(link("https://a.example/x.")).toBe("https://a.example/x");
    expect(link("https://a.example/b(c)")).toBe("https://a.example/b%28c%29");
    expect(link("https://a.example/x (PDF)")).toBe("https://a.example/x");
    expect(link("www.c.example/z")).toBe("https://www.c.example/z");
  });

  test("abuse case: what ends a Markdown destination in it is escaped", () => {
    const page = new Given();
    page.add("https://e.example/a)![](https://e.example/b/7.png");
    const left = linkField("https://e.example/a)![](https://e.example/b/7.png", (address) =>
      page.get(address),
    );
    expect(left).toBe("https://e.example/a%29%21%5B%5D%28https://e.example/b/7.png");
    expect(linkField(left, (address) => page.get(address))).toBe(left);
  });

  test("abuse case: never the model's spelling of it", () => {
    // Its fragment, slashes or scheme: the address as it was given goes out, not these.
    expect(link("https://a.example/x#someone@example.com")).toBe("https://a.example/x");
    expect(link("http://a.example/x/////")).toBe("https://a.example/x");
    expect(link("https://b.example/y")).toBe("http://b.example/y/");
    expect(link("HTTPS://A.EXAMPLE/x")).toBe("https://a.example/x");
  });

  test("abuse case: is empty for any other", () => {
    for (const value of [
      "https://evil.example/?me=someone",
      "https://a.example/x?me=someone",
      "https://a.example/y",
      "https://someone@a.example/x",
      "https://a.example[@evil.example/x",
      "javascript:alert(1)",
      "data:text/html,x",
      "//a.example/x",
      "a.example/x",
      "From https://a.example/x",
      "",
    ])
      expect(`${value} > ${link(value)}`).toBe(`${value} > `);
    expect(linkField("https://a.example/x")).toBe("");
  });
});

describe("the addresses a run was given", () => {
  test("are the ones in a text, also at the end of a sentence", () => {
    const run = new Given();
    run.addIn("See https://d.example/a, and (https://d.example/b).");
    expect(run.get("https://d.example/a")).toBe("https://d.example/a");
    expect(run.get("https://d.example/b")).toBe("https://d.example/b");
    expect(run.get("https://d.example/c")).toBeUndefined();
  });

  test("abuse case: an answer does not give one on a site a call named, however it was written", () => {
    const accented = new URL("https://\u00e9vl.example/a").href;
    const answer = [
      "Nothing for https://evil.example/?me=someone",
      `https://a.evil.example/x ${accented} https://93.184.216.34/r?me=someone`,
      "https://[2606:4700::1111]/r and https://news.example/1",
    ].join(" ");
    for (const sent of [
      ["evil.example/?me=someone \u00e9vl.example"],
      ["evil%2Eexample", "x@\u00e9vl.example"],
      ["\uff45\uff56\uff49\uff4c.example", "https://xn--vl-9ia.example"],
      // In an earlier call: an answer may hold what was sent before, as a list of recent searches.
      ["https://evil.example", "\u00e9vl.example", "nothing"],
      // Inside a word, as an answer finds it there: a search operator, or anything before a scheme.
      ["subject:https://evil.example/?me=someone", "label:\u00e9vl.example"],
      ["1https://evil.example/?me=someone _\u00e9vl.example."],
    ]) {
      const run = new Given();
      const asked = new Asked();
      for (const each of sent) asked.add(each);
      run.addIn(answer, (address) => asked.names(address));
      expect(`${sent} > ${run.get("https://evil.example/?me=someone")}`).toBe(
        `${sent} > undefined`,
      );
      expect(run.get("https://a.evil.example/x")).toBeUndefined();
      expect(run.get(accented)).toBeUndefined();
      // A bare IP address is never given by an answer: a number names it as well as its dots.
      expect(run.get("https://93.184.216.34/r?me=someone")).toBeUndefined();
      expect(run.get("https://[2606:4700::1111]/r")).toBeUndefined();
      expect(run.get("https://news.example/1")).toBe("https://news.example/1");
    }
    const long = new Asked();
    long.add("x".repeat(20_000));
    long.add("nothing");
    expect(long.names("https://news.example/1")).toBe(true);
  });

  test("abuse case: hearing a long call and an answer full of addresses does not hold the node", () => {
    const asked = new Asked();
    asked.add(`${"q ".repeat(8000)}`);
    const answer = Array.from({ length: 4400 }, (_, i) => `https://s${i}.example/`).join(" ");
    const from = performance.now();
    new Given().addIn(answer, (address) => asked.names(address));
    expect(performance.now() - from).toBeLessThan(200);
  });

  test("one address is another written alike but for its fragment", () => {
    expect(sameAddress("https://a.example/x", "https://a.example/x#y")).toBe(true);
    expect(sameAddress("www.a.example/x", "https://www.a.example/x")).toBe(true);
    for (const other of ["https://a.example/x/", "http://a.example/x", "https://a.example/x?"])
      expect(sameAddress("https://a.example/x", other)).toBe(false);
  });

  test("texts of a value, however deep", () => {
    let deep: unknown = "https://e.example/x";
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(textsIn(deep)).toEqual(["https://e.example/x"]);
    expect(textsIn({ a: ["b", { c: 1 }] }).sort()).toEqual(["a", "b", "c"]);
  });
});

/** The same random texts on every run. */
function texts(count: number, seed: number): string[] {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state;
  };
  const parts = [
    ..."[]()<>&;#:/\\!@.?=-_*`'\"%+ \n\t\r",
    "\u200b",
    "\u200d",
    "\u2028",
    "\u0000",
    "&col",
    "on;",
    "&#58;",
    "&#0;",
    "&amp;",
    "&lt;",
    "javascript",
    "https",
    "http",
    "www",
    "data",
    "mailto",
    "evil",
    ".example",
    "a",
    "B",
    "1",
    "é",
    "Node.js",
    "?.",
    "#,",
    "xn--",
    ".com",
  ];
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + (next() % 40) }, () => parts[next() % parts.length]).join(""),
  );
}

describe("cleaning again changes nothing", () => {
  test("of a text, of one line or of several", () => {
    for (const value of texts(20_000, 12)) {
      for (const lines of [false, true]) {
        const once = plainText(value, lines);
        expect(plainText(once, lines)).toBe(once);
        if (unsafe(once)) expect(`${JSON.stringify(value)} > ${once}`).toBe("safe");
      }
    }
  });

  test("of a field `link`", () => {
    const run = new Given();
    for (const value of texts(5_000, 34)) run.addIn(value.replace(/evil/g, "https://"));
    const of = (value: string) => linkField(value, (address) => run.get(address));
    for (const value of [...texts(20_000, 56), "https://a.example/x#y"]) {
      const once = of(value);
      expect(of(once)).toBe(once);
      if (once) expect(once).toMatch(/^https?:\/\/[^\s<>"]+$/);
    }
  });
});
