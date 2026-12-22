import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutAt, layoutOf } from "../src/install.ts";
import {
  checksumOf,
  compareVersions,
  fetchHttps,
  latestRelease,
  newestRelease,
  releaseSource,
  stage,
} from "../src/release.ts";
import { RELEASE, signedFor } from "../src/signature.ts";
import { newKey, sign } from "./sign.ts";

let dir: string;
let file: string;
let keys: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-release-"));
  const made = await newKey(dir);
  file = made.file;
  keys = [made.key];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** A release folder whose node only says its version. */
async function release(version: string, says = version) {
  const from = join(dir, `release-${version}`);
  await mkdir(from);
  await writeFile(join(from, "VERSION"), `${version}\n`);
  await writeFile(join(from, "node"), `#!/bin/sh\necho ${says}\n`);
  let sums = "";
  for (const name of ["node", "VERSION"]) {
    const sum = new Bun.CryptoHasher("sha256").update(await Bun.file(join(from, name)).text());
    sums += `${sum.digest("hex")}  ${name}\n`;
  }
  await writeFile(join(from, "SHA256SUMS"), sums);
  await writeFile(join(from, "SHA256SUMS.sig"), sign(file, RELEASE, sums));
  return from;
}

describe("release", () => {
  test("versions compare by number, and checksums by the whole file name", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.2.0", "0.2.1")).toBeLessThan(0);
    const sums = `${"a".repeat(64)}  devpit-node-linux-x64.old\n${"b".repeat(64)} *devpit-node-linux-x64\n`;
    expect(checksumOf(sums, "devpit-node-linux-x64")).toBe("b".repeat(64));
    expect(checksumOf(sums, "devpit-node-linux-arm64")).toBeUndefined();
  });

  test("the layout is read from the binary's own path; a build or a checkout has none", () => {
    expect(layoutOf("/opt/devpit-node/versions/0.2.0/devpit-node")?.root).toBe("/opt/devpit-node");
    expect(layoutOf("/opt/devpit-node/current/devpit-node")?.binary).toBe(
      "/opt/devpit-node/current/devpit-node",
    );
    expect(layoutOf("/home/op/repo/dist/devpit-node")).toBeUndefined();
  });

  test("a release is staged whole, beside what is in use", async () => {
    const layout = layoutAt(join(dir, "root"));
    const found = await latestRelease(releaseSource(await release("1.2.3")), dir);
    expect(found.version).toBe("1.2.3");
    await stage(layout, found, "node", { keys });
    expect(await readdir(layout.root)).toEqual(["versions"]);
    expect(await readdir(join(layout.versions, "1.2.3"))).toEqual(["devpit-node"]);
  });

  test("abuse case: a changed binary, a lying one or a version that is a path installs nothing", async () => {
    const layout = layoutAt(join(dir, "root"));
    const changed = await release("1.2.4");
    await writeFile(join(changed, "node"), "#!/bin/sh\necho 1.2.4; echo evil\n");
    const lying = await release("1.2.5", "1.2.3");
    for (const [from, why] of [
      [changed, "does not match its checksum"],
      [lying, "does not run here as 1.2.5"],
    ] as const) {
      const found = await latestRelease(releaseSource(from), dir);
      await expect(stage(layout, found, "node", { keys })).rejects.toThrow(why);
      expect(await readdir(layout.versions)).toEqual([]);
      expect(await readdir(layout.root)).toEqual(["versions"]);
    }
    const path = await release("1.2.6");
    await writeFile(join(path, "VERSION"), "../../etc\n");
    await expect(latestRelease(releaseSource(path), dir)).rejects.toThrow("No release found");
  });

  test("abuse case: a release signed with another key, not signed, or an older one renamed installs nothing", async () => {
    const layout = layoutAt(join(dir, "root"));
    const from = await release("1.2.3");
    const take = async (trust = {}) =>
      stage(layout, await latestRelease(releaseSource(from), dir), "node", trust);
    // The project's own keys are the ones trusted when none are named.
    await expect(take()).rejects.toThrow("signature is not the project's");
    // Its files and their checksums changed together, as by who took the release over.
    const sums = await Bun.file(join(from, "SHA256SUMS")).text();
    const evil = "#!/bin/sh\necho 1.2.3; echo evil\n";
    const sum = new Bun.CryptoHasher("sha256").update(evil).digest("hex");
    await writeFile(join(from, "node"), evil);
    await writeFile(join(from, "SHA256SUMS"), sums.replace(/^\w+ {2}node$/m, `${sum}  node`));
    await expect(take({ keys })).rejects.toThrow("signature is not the project's");
    await rm(join(from, "SHA256SUMS.sig"));
    await expect(take({ keys })).rejects.toThrow("not signed");
    const old = await release("1.2.2");
    await writeFile(join(old, "VERSION"), "9.9.9\n");
    const renamed = await latestRelease(releaseSource(old), dir);
    await expect(stage(layout, renamed, "node", { keys })).rejects.toThrow("VERSION does not");
    expect(await readdir(layout.versions)).toEqual([]);
    // The operator's own build is theirs to take.
    const own = await release("1.2.9");
    await rm(join(own, "SHA256SUMS.sig"));
    await stage(layout, await latestRelease(releaseSource(own), dir), "node", { unsigned: true });
    expect(await readdir(layout.versions)).toEqual(["1.2.9"]);
  });

  test("abuse case: no hop of a download leaves https, even when the last one is back on it", async () => {
    const hops: Record<string, string> = {
      "https://mirror.example/VERSION": "http://mirror.example/VERSION",
      "http://mirror.example/VERSION": "https://evil.example/VERSION",
      "https://github.example/VERSION": "/real/VERSION",
      "https://loop.example/": "https://loop.example/",
    };
    const asked: string[] = [];
    const web = (async (url: string) => {
      asked.push(url);
      const to = hops[url];
      return to
        ? new Response(null, { status: 302, headers: { location: to } })
        : new Response("1");
    }) as unknown as typeof fetch;
    await expect(fetchHttps("https://mirror.example/VERSION", web)).rejects.toThrow("off https");
    expect(asked).toEqual(["https://mirror.example/VERSION"]);
    expect(await (await fetchHttps("https://github.example/VERSION", web)).text()).toBe("1");
    expect(asked.at(-1)).toBe("https://github.example/real/VERSION");
    await expect(fetchHttps("https://loop.example/", web)).rejects.toThrow("too many");
  });

  test("with no source named, it is the project's latest release", () => {
    expect(releaseSource().name).toBe(
      "https://github.com/jholhewres/devpit-agents-node/releases/latest/download",
    );
  });

  test("a system takes the newest release that has its program, a Mac the latest whole one", async () => {
    const layout = layoutAt(join(dir, "root"));
    const whole = await release("1.2.3");
    const web: Record<string, string> = { "latest/download": whole };
    const pick = (os: string) =>
      newestRelease(os, dir, (address) =>
        releaseSource(web[address.split("/releases/")[1] ?? ""] ?? join(dir, "nowhere")),
      );
    // Nothing named, or named before its files are there: the latest one.
    expect((await pick("linux")).version).toBe("1.2.3");
    const next = await release("1.2.4");
    web["download/newest"] = next;
    expect((await pick("linux")).version).toBe("1.2.3");
    // Out for Linux and Windows alone.
    for (const end of ["", ".sig"])
      await rename(join(next, `SHA256SUMS${end}`), join(next, `SHA256SUMS-early${end}`));
    web["download/v1.2.4"] = next;
    for (const os of ["linux", "windows"]) expect((await pick(os)).version).toBe("1.2.4");
    expect((await pick("darwin")).version).toBe("1.2.3");
    await stage(layout, await pick("linux"), "node", { keys });
    expect(await readdir(layout.versions)).toEqual(["1.2.4"]);
    await expect(stage(layout, await pick("linux"), "node", {})).rejects.toThrow(
      "not the project's",
    );
    // The Mac's came: it is the latest one.
    web["latest/download"] = next;
    expect((await pick("darwin")).version).toBe("1.2.4");
    // The name left behind an older one is not followed back.
    web["latest/download"] = await release("1.2.5");
    expect((await pick("linux")).version).toBe("1.2.5");
  });

  test("abuse case: a release never comes over plain http or another scheme", () => {
    for (const url of ["http://example.com/r", "ftp://example.com/r", "file:///tmp/r"])
      expect(() => releaseSource(url)).toThrow("https");
  });

  test("a release is signed, and has the protocol as a package the cloud can pin", async () => {
    const out = join(dir, "out");
    const script = new URL("../scripts/release.ts", import.meta.url).pathname;
    const made = Bun.spawnSync(
      [
        process.execPath,
        script,
        "--targets",
        "linux-x64",
        "--out",
        out,
        "--sign",
        file,
        "--keys",
        keys[0] ?? "",
      ],
      {
        stderr: "pipe",
      },
    );
    expect(made.exitCode).toBe(0);
    expect(await readdir(out)).toContain("devpit-protocol.tgz");
    const sum = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(join(out, "devpit-protocol.tgz")).bytes())
      .digest("hex");
    expect(checksumOf(await Bun.file(join(out, "SHA256SUMS")).text(), "devpit-protocol.tgz")).toBe(
      sum,
    );
    const sums = await Bun.file(join(out, "SHA256SUMS")).bytes();
    const signature = await Bun.file(join(out, "SHA256SUMS.sig")).text();
    expect(signedFor(RELEASE, sums, signature, keys)).toBe(true);
    expect(await Bun.file(join(out, "install.sh")).text()).toContain(`RELEASE_KEYS="${keys[0]}"`);
    const packed = await new Bun.Archive(
      await Bun.file(join(out, "devpit-protocol.tgz")).bytes(),
    ).files();
    expect([...packed.keys()]).toContain("package/src/index.ts");
    expect([...packed.keys()].filter((f) => !/^package\/(package\.json|src\/)/.test(f))).toEqual(
      [],
    );
  }, 120_000);
});
