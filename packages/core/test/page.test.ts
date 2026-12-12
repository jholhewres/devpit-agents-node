import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { decodeEntities, openPage, type PageOptions } from "../src/web/page.ts";

const ARTICLE = `<!doctype html><html><head><meta charset="utf-8"><title>Rivers &amp; lakes &mdash; News</title>
<meta property="article:published_time" content="2026-12-11T08:00:00Z">
<style>.a{color:red}</style><script>var hidden = "from a script";</script></head>
<body><nav><a href="/menu">The whole menu</a></nav>
<svg><title>A drawing</title></svg><h1>Rivers &amp; lakes</h1><p>The river rose <b>two</b> metres&nbsp;today.</p><p>Not&iacute;cia em portugu&ecirc;s.</p>
<template>from a template</template><table><tr><td>a</td><td>b</td></tr></table>
<a href="/more?x=1&amp;y=2#part">Read more about it</a> <a href="javascript:alert(1)">A script here</a>
<a href="http://user:pass@example.com/">With a password</a></body></html>`;

let server: ReturnType<typeof Bun.serve>;
const asked: { path: string; headers: Headers }[] = [];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      asked.push({ path: pathname, headers: request.headers });
      const html = (
        body: string | Uint8Array<ArrayBuffer> | ReadableStream,
        headers: Record<string, string> = {},
      ) =>
        new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
      const to = searchParams.get("to");
      if (to) return new Response(null, { status: 302, headers: { location: to } });
      if (pathname === "/gzip") return html(gzipSync(ARTICLE), { "content-encoding": "gzip" });
      if (pathname === "/br")
        return html(brotliCompressSync(ARTICLE), { "content-encoding": "br" });
      if (pathname === "/bomb")
        return html(gzipSync(Buffer.alloc(200 * 1024 * 1024, "a")), { "content-encoding": "gzip" });
      if (pathname === "/big") return html(`<p>${"word ".repeat(2_000_000)}</p>`);
      if (pathname === "/latin")
        return new Response(new Uint8Array([0x3c, 0x70, 0x3e, 0x6e, 0xe3, 0x6f]), {
          headers: { "content-type": "text/html; charset=ISO-8859-1" },
        });
      if (pathname === "/plain")
        return new Response("one\r\ntwo", { headers: { "content-type": "text/plain" } });
      if (pathname === "/pdf")
        return new Response("%PDF", { headers: { "content-type": "application/pdf" } });
      if (pathname === "/ld")
        return html(
          `<title>x</title><script type="application/ld+json">{"@graph":[{"datePublished":"2026-12-10"}]}</script><p>y</p>`,
        );
      if (pathname === "/slow")
        return html(
          new ReadableStream({
            async pull(controller) {
              await Bun.sleep(200);
              controller.enqueue(new TextEncoder().encode("<p>more</p>"));
            },
          }),
        );
      if (pathname === "/tags") return html("<div>".repeat(200_000));
      // Each end looks for its start among all that are open.
      if (pathname === "/ends") return html("<b>".repeat(19_000) + "</i>".repeat(600_000));
      if (pathname === "/stuck") {
        const start = gzipSync("<p>word</p>".repeat(20_000)).subarray(0, 200);
        const body = new ReadableStream({ start: (controller) => controller.enqueue(start) });
        return html(body, { "content-encoding": "gzip" });
      }
      if (pathname === "/gone") return new Response("no", { status: 404 });
      return html(ARTICLE);
    },
  });
});
afterAll(() => server.stop(true));

/** Names this test made up, all at its own server, which alone may be reached besides. */
const names: Record<string, string[]> = { "news.example": ["127.0.0.1"] };
const here: PageOptions = {
  lookup: async (host) => (names[host] ?? []).map((address) => ({ address })),
  mayReach: (address, port) => address === "127.0.0.1" && port === server.port,
};
const at = (path: string) => `http://news.example:${server.port}${path}`;

describe("a page's text", () => {
  test("is what a reader sees, with its title, its date and where its links go", async () => {
    const page = await openPage(at("/a#part"), here);
    expect(page).toEqual({
      url: at("/a"),
      title: "Rivers & lakes — News",
      published: "2026-12-11",
      text: "Rivers & lakes\nThe river rose two metres today.\nNotícia em português.\na b\nRead more about it A script here\nWith a password",
      links: [{ text: "Read more about it", url: at("/more?x=1&y=2") }],
      cut: false,
    });
  });

  test("comes the same packed, in another character set, or plain", async () => {
    const plain = await openPage(at("/a"), here);
    for (const path of ["/gzip", "/br"])
      expect((await openPage(at(path), here)).text).toBe(plain.text);
    expect((await openPage(at("/latin"), here)).text).toBe("não");
    expect((await openPage(at("/plain"), here)).text).toBe("one\ntwo");
    expect((await openPage(at("/ld"), here)).published).toBe("2026-12-10");
  });

  test("character references become their characters once, and unknown ones stay", () => {
    expect(decodeEntities("&eacute;&#233;&#xE9;&Ccedil;&amp;lt;&nope;&#0;&#xD800;")).toBe(
      "éééÇ&lt;&nope;&#0;&#xD800;",
    );
  });

  test("nothing of the operator's goes with the request", async () => {
    asked.length = 0;
    await openPage(at("/a"), here);
    expect([...(asked[0]?.headers.keys() ?? [])].sort()).toEqual([
      "accept",
      "accept-encoding",
      "accept-language",
      "connection",
      "host",
      "user-agent",
    ]);
  });
});

describe("abuse cases: what is not opened", () => {
  const refused = async (address: string, options?: PageOptions) =>
    openPage(address, options).then(
      (page) => `opened ${page.url}`,
      (error: Error) => error.message,
    );
  const closed = "That address is not open to the web, so it is not opened.";

  test("this computer and private networks, however they are written", async () => {
    asked.length = 0;
    const port = server.port;
    for (const address of [
      "http://localhost/",
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://0x7f.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://0.0.0.0/",
      `http://127.0.0.1:${port}/`,
      `http://localhost:${port}/`,
    ])
      expect(`${address} ${await refused(address)}`).toBe(`${address} ${closed}`);
    expect(asked).toEqual([]);
  });

  test("a name with any address that is not the internet's, and any port but the web's", async () => {
    const lookup = (...all: string[]) => ({
      lookup: async () => all.map((address) => ({ address })),
    });
    for (const all of [["127.0.0.1"], ["1.1.1.1", "10.0.0.1"], ["::1"], []])
      expect(await refused("https://news.example/", lookup(...all))).toBe(closed);
    for (const port of [22, 25, 5432, 8080])
      expect(await refused(`http://news.example:${port}/`, lookup("1.1.1.1"))).toBe(closed);
  });

  test("a redirect to a private network, or one that never ends", async () => {
    asked.length = 0;
    for (const to of ["http://192.168.1.1/", "http://localhost/", "//10.0.0.1/", "http://[::1]/"])
      expect(await refused(at(`/r?to=${encodeURIComponent(to)}`), here)).toBe(closed);
    expect(asked).toHaveLength(4);
    expect(await refused(at(`/r?to=${encodeURIComponent("file:///etc/passwd")}`), here)).toBe(
      "Only http and https pages can be opened.",
    );
    const round = `/r?to=${encodeURIComponent("/r?to=%2Fr")}`;
    expect(await refused(at(round), here)).toStartWith("opened");
    names["loop.example"] = ["127.0.0.1"];
    const loop = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 302, headers: { location: "/" } }),
    });
    const mayReach = (_: string, port: number) => port === loop.port;
    expect(await refused(`http://loop.example:${loop.port}/`, { ...here, mayReach })).toBe(
      "The page redirects too many times.",
    );
    await loop.stop(true);
  });

  test("the address connected to is the one that was checked: the name is asked once", async () => {
    let times = 0;
    const lookup = async () => [{ address: times++ ? "10.0.0.1" : "127.0.0.1" }];
    expect(await refused(at("/a"), { ...here, lookup })).toBe(`opened ${at("/a")}`);
    expect(times).toBe(1);
  });

  test("what is no page: other schemes, logins in the address, files, errors", async () => {
    for (const [address, why] of [
      ["file:///etc/passwd", "Only http and https pages can be opened."],
      ["ftp://news.example/", "Only http and https pages can be opened."],
      ["not an address", "That is not a web address."],
      [`http://news.example/${"a".repeat(2000)}`, "That is not a web address."],
      [
        "http://user:pass@news.example/",
        "An address with a user or a password in it is not opened.",
      ],
      [at("/pdf"), "It is a file, not a page of text."],
      [at("/gone"), "The page answered with the status 404."],
    ] as const)
      expect(await refused(address, here)).toBe(why);
  });

  test("a redirect goes only where the caller lets it", async () => {
    const asks: string[] = [];
    const to = (path: string) => at(`/r?to=${encodeURIComponent(path)}`);
    const mayGo = (address: string) => asks.push(address) > 0 && !address.includes("away");
    expect((await openPage(to(at("/plain")), { ...here, mayGo })).text).toBe("one\ntwo");
    expect(asks).toEqual([at("/plain")]);
    const n = asked.length;
    expect(await refused(to(at("/away?me=someone")), { ...here, mayGo })).toBe(
      "The page sends on to another site, which is not opened.",
    );
    expect(asked.slice(n).map((each) => each.path)).toEqual(["/r"]);
  });

  test("the address the internet sees this computer at is closed, and told as such", async () => {
    const lookup = async () => [{ address: "203.1.2.9" }];
    const error = await openPage("http://router.example/", { lookup, outside: "203.1.2.9" }).catch(
      (error) => error,
    );
    expect([error.message, error.closed]).toEqual([
      "That address is not open to the web, so it is not opened.",
      true,
    ]);
    const gone = await openPage(at("/gone"), here).catch((error) => error);
    expect(gone.closed).toBe(false);
  });

  test("a page larger than what is read is cut, packed or not, and one too slow is left", async () => {
    const big = await openPage(at("/big"), here);
    expect([big.cut, big.text.length]).toEqual([true, 20_000]);
    expect((await openPage(at("/tags"), here)).cut).toBe(true);
    const started = performance.now();
    expect((await openPage(at("/ends"), here)).cut).toBe(true);
    expect(performance.now() - started).toBeLessThan(3000);
    const from = performance.now();
    const bomb = await openPage(at("/bomb"), here);
    expect([bomb.cut, bomb.text.length]).toEqual([true, 20_000]);
    expect(performance.now() - from).toBeLessThan(3000);
    expect(await refused(at("/slow"), { ...here, timeoutMs: 700 })).toBe("The page took too long.");
    expect(await refused(at("/stuck"), { ...here, timeoutMs: 300 })).toBe(
      "The page took too long.",
    );
    const never = { ...here, lookup: () => new Promise<never>(() => {}), timeoutMs: 200 };
    expect(await refused(at("/a"), never)).toBe("The page took too long.");
    const stop = AbortSignal.abort();
    expect(await refused(at("/a"), { ...here, signal: stop })).toBe("The page took too long.");
  });
});
