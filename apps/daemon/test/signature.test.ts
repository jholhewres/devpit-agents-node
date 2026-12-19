import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE, ROLLOUT, signedFor, TRUSTED_KEYS } from "../src/signature.ts";
import { newKey, sign } from "./sign.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-signature-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const bytes = (text: string) => new TextEncoder().encode(text);

test("a signature ssh-keygen made is taken for its text, its key and its purpose alone", async () => {
  const { file, key } = await newKey(dir);
  const other = await newKey(dir, "other");
  const text = "a file's checksum\n";
  const good = sign(file, RELEASE, text);
  expect(signedFor(RELEASE, bytes(text), good, [other.key, key])).toBe(true);
  expect(signedFor(RELEASE, bytes(`${text} `), good, [key])).toBe(false);
  expect(signedFor(RELEASE, bytes(text), good, [other.key])).toBe(false);
  expect(signedFor(RELEASE, bytes(text), good)).toBe(false);
  expect(signedFor(ROLLOUT, bytes(text), good, [key])).toBe(false);
  expect(signedFor(RELEASE, bytes(text), sign(file, ROLLOUT, text), [key])).toBe(false);
});

test("abuse case: a signature changed at any byte, cut short or not one at all is refused", async () => {
  const { file, key } = await newKey(dir);
  const [, body = ""] = /-----\n([^-]+)\n-----/.exec(sign(file, RELEASE, "x")) ?? [];
  const blob = Buffer.from(body, "base64");
  const armor = (b: Buffer) =>
    `-----BEGIN SSH SIGNATURE-----\n${b.toString("base64")}\n-----END SSH SIGNATURE-----\n`;
  const taken = (b: Buffer) => signedFor(RELEASE, bytes("x"), armor(b), [key]);
  expect(taken(blob)).toBe(true);
  for (let i = 0; i < blob.length; i++) {
    const changed = Buffer.from(blob);
    changed[i] = (changed[i] ?? 0) ^ 1;
    expect(taken(changed)).toBe(false);
    expect(taken(blob.subarray(0, i))).toBe(false);
  }
  expect(taken(Buffer.concat([blob, Buffer.from([0])]))).toBe(false);
  for (const none of ["", "unsigned", body])
    expect(signedFor(RELEASE, bytes("x"), none, [key])).toBe(false);
});

test("a release signed with the reserve, the second key trusted, is taken; with one of neither, refused", async () => {
  const first = await newKey(dir, "first");
  const reserve = await newKey(dir, "reserve");
  const outside = await newKey(dir, "outside");
  const trusted = [first.key, reserve.key];
  const taken = (file: string) => signedFor(RELEASE, bytes("x"), sign(file, RELEASE, "x"), trusted);
  expect([first, reserve, outside].map(({ file }) => taken(file))).toEqual([true, true, false]);
  // What nodes ship with: the key in use and its reserve, two that differ.
  expect(new Set(TRUSTED_KEYS).size).toBe(2);
});

test("the installer trusts the keys the node does", async () => {
  const script = await Bun.file(new URL("../../../install/node.sh", import.meta.url)).text();
  const [, keys = ""] = /^RELEASE_KEYS="([^"]+)"$/m.exec(script) ?? [];
  expect(keys.split(",")).toEqual([...TRUSTED_KEYS]);
});
