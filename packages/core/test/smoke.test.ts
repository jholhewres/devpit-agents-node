import { expect, test } from "bun:test";
import * as core from "@devpit/node-core";

test("@devpit/node-core resolves by package name", () => {
  expect(typeof core).toBe("object");
});
