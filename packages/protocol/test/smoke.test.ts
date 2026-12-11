import { expect, test } from "bun:test";
import * as protocol from "@devpit/protocol";

test("@devpit/protocol resolves by package name", () => {
  expect(typeof protocol).toBe("object");
});
