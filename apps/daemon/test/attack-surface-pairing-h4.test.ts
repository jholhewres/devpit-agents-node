import { expect, test } from "bun:test";
import { releaseSources } from "../src/release.ts";

test("surface-pairing-h4: a release source's name never holds the password of its address", () => {
  const secret = "example-mirror-password";
  let names = "";
  try {
    names = releaseSources(`https://ci:${secret}@mirror.example.test/node`, {})
      .map((source) => source.name)
      .join(" ");
  } catch {
    // Refusing such an address is as good as hiding it.
  }
  expect(
    names.includes(secret),
    "devflow-hole h4: the update log line carries the mirror password",
  ).toBe(false);
});
