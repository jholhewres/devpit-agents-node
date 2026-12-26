import { expect, test } from "bun:test";
import { stillOn } from "../src/codex/config.ts";
import { loggedOf, problemOf, withoutKey } from "../src/codex/problem.ts";

const KEY = "sk-proj-Ab12Cd34Ef56Gh78Ij90";

test("only the type of an error and the node's own words are told", () => {
  const message = `Incorrect API key provided: ${KEY}`;
  for (const [codexErrorInfo, type] of [
    ["unauthorized", "unauthorized"],
    [{ responseTooManyFailedAttempts: { httpStatusCode: 401 } }, "unauthorized"],
    [{ httpConnectionFailed: { httpStatusCode: 503 } }, "httpConnectionFailed"],
    [KEY, "other"],
    [{ [KEY]: {} }, "other"],
    ["constructor", "other"],
    [null, "other"],
  ] as const) {
    const problem = problemOf({ codexErrorInfo, message });
    expect(problem.type).toBe(type);
    expect(JSON.stringify(problem)).not.toMatch(/Incorrect|sk-|Ab12/);
  }
  expect(problemOf({ message: "unexpected status 401 Unauthorized" }).type).toBe("unauthorized");
  expect(problemOf(undefined).message).toBe("Codex ended the turn with an error. (other)");
});

test("the log keeps nothing a provider wrote to a conversation with a document", () => {
  expect(loggedOf(`refused: ${KEY}`, KEY)).toEqual({ wrote: "refused: [key]" });
  expect(loggedOf("your request was: the document", KEY, true)).toEqual({});
});

test("the key and each piece of it are taken out, however they are cut or masked", () => {
  expect(withoutKey(`Incorrect key: ${KEY}. See more.`, KEY)).toBe(
    "Incorrect key: [key] See more.",
  );
  expect(withoutKey("given sk-proj-****Ij90 here", KEY)).toBe("given [key] here");
  expect(withoutKey("ends in ...Ij90", KEY)).toBe("ends in ...[key]");
  expect(withoutKey("has 12Cd34Ef inside", KEY)).toBe("has [key] inside");
  expect(withoutKey("another: sk-live-zzzz", KEY)).toBe("another: [key]");
  expect(withoutKey("opaque-1234 refused", " opaque-1234\n")).toBe("[key] refused");
  expect(withoutKey("the model is gone", KEY)).toBe("the model is gone");
  expect(withoutKey("no key kept", undefined)).toBe("no key kept");
});

test("a list of features that does not say the shell is off counts as one that is on", () => {
  const off = { name: "shell_tool", enabled: false };
  expect(stillOn([off, { name: "unified_exec", enabled: true }])).toEqual([]);
  for (const listed of [[], [{ name: "shell_tool" }], [off, { name: "shell_tool", enabled: true }]])
    expect(stillOn(listed)).toEqual(["features.shell_tool"]);
  expect(stillOn([off, { name: "hooks", enabled: true }])).toEqual(["features.hooks"]);
});
