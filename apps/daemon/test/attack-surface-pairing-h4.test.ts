import { expect, test } from "bun:test";
import { releaseSource } from "../src/release.ts";

test("surface-pairing-h4: a release source's name never holds the password of its address", () => {
  const secret = "example-mirror-password";
  let names = "";
  try {
    names = releaseSource(`https://ci:${secret}@mirror.example.test/node`).name;
  } catch {
    // Refusing such an address is as good as hiding it.
  }
  expect(
    names.includes(secret),
    "devflow-hole h4: the update log line carries the mirror password",
  ).toBe(false);
});
