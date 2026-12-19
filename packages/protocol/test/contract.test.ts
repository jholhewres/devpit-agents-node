import { describe, expect, test } from "bun:test";
import {
  decodeCloudToNode,
  decodeNodeToCloud,
  encodeCloudToNode,
  encodeNodeToCloud,
  grantRequest,
  grantResponse,
  httpError,
  isCompatible,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  parseWith,
  pollRequest,
  pollResponse,
} from "@devpit/protocol";
import handshake from "./fixtures/handshake.json";
import pairing from "./fixtures/pairing.json";

describe("handshake fixtures", () => {
  for (const [type, fixture] of Object.entries(handshake.nodeToCloud)) {
    test(`node → cloud ${type} parses and round-trips`, () => {
      const decoded = decodeNodeToCloud(JSON.stringify(fixture));
      expect(decoded).toEqual({ ok: true, message: fixture as never });
      if (!decoded.ok) throw new Error("decode failed");
      expect(JSON.parse(encodeNodeToCloud(decoded.message))).toEqual(fixture);
    });
  }
  for (const [type, fixture] of Object.entries(handshake.cloudToNode)) {
    test(`cloud → node ${type} parses and round-trips`, () => {
      const decoded = decodeCloudToNode(JSON.stringify(fixture));
      expect(decoded).toEqual({ ok: true, message: fixture as never });
      if (!decoded.ok) throw new Error("decode failed");
      expect(JSON.parse(encodeCloudToNode(decoded.message))).toEqual(fixture);
    });
  }
});

describe("pairing fixtures", () => {
  const cases = [
    ["grant request", grantRequest, pairing.grantRequest],
    ["grant response", grantResponse, pairing.grantResponse],
    ["poll request", pollRequest, pairing.pollRequest],
    ["http error", httpError, pairing.httpError],
    ...pairing.pollResponses.map((r) => [`poll response ${r.status}`, pollResponse, r] as const),
  ] as const;
  for (const [name, schema, fixture] of cases) {
    test(`${name} parses and round-trips`, () => {
      const parsed = parseWith(schema, JSON.parse(JSON.stringify(fixture)));
      expect(parsed).toEqual({ ok: true, value: fixture as never });
    });
  }
});

describe("malformed envelopes", () => {
  test("a message without v is rejected as unsupported_version", () => {
    expect(decodeCloudToNode('{"type":"ping"}')).toEqual({
      ok: false,
      error: { code: "unsupported_version" },
    });
  });

  test("a message with another major version is rejected", () => {
    expect(decodeCloudToNode('{"v":2,"type":"ping"}')).toEqual({
      ok: false,
      error: { code: "unsupported_version" },
    });
  });

  test("an unknown type is rejected with its name", () => {
    expect(decodeCloudToNode('{"v":1,"type":"shell.exec","cmd":"rm -rf /"}')).toEqual({
      ok: false,
      error: { code: "unknown_type", type: "shell.exec" },
    });
  });

  test("a message meant for the other direction is unknown here", () => {
    expect(decodeCloudToNode(JSON.stringify(handshake.nodeToCloud.hello))).toMatchObject({
      ok: false,
      error: { code: "unknown_type", type: "hello" },
    });
  });

  test("invalid JSON, non-objects and bad payloads never throw", () => {
    expect(decodeCloudToNode("{nope")).toEqual({ ok: false, error: { code: "invalid_json" } });
    expect(decodeCloudToNode("[1]")).toEqual({ ok: false, error: { code: "not_an_object" } });
    expect(decodeCloudToNode('{"v":1,"type":"refused","reason":"because"}')).toEqual({
      ok: false,
      error: {
        code: "invalid_message",
        type: "refused",
        issues: [{ path: "reason", code: "invalid_value" }],
      },
    });
  });
});

describe("compatibility", () => {
  test("the same version is compatible", () => {
    expect(isCompatible(PROTOCOL_VERSION)).toBe(true);
  });

  test("the previous minor is accepted, older minors are outdated", () => {
    expect(isCompatible("1.2", "1.3")).toBe(true);
    expect(isCompatible("1.1", "1.3")).toBe(false);
  });

  test("a newer minor of the same major is accepted", () => {
    expect(isCompatible("1.4", "1.3")).toBe(true);
  });

  test("another major or a malformed version is outdated", () => {
    expect(isCompatible("2.0", "1.0")).toBe(false);
    expect(isCompatible("0.9", "1.0")).toBe(false);
    expect(isCompatible("1", "1.0")).toBe(false);
  });
});

describe("abuse cases", () => {
  test("a message larger than the limit is rejected before parsing", () => {
    const big = `{"v":1,"type":"ping","pad":"${"x".repeat(MAX_MESSAGE_BYTES)}"}`;
    expect(decodeCloudToNode(big)).toEqual({ ok: false, error: { code: "too_large" } });
    expect(decodeCloudToNode(new TextEncoder().encode(big))).toEqual({
      ok: false,
      error: { code: "too_large" },
    });
  });

  test("a __proto__ key does not reach the parsed message's prototype", () => {
    const raw =
      '{"v":1,"type":"ping","id":"p1","__proto__":{"polluted":true},"constructor":{"x":1}}';
    const decoded = decodeCloudToNode(raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(Object.getPrototypeOf(decoded.message)).toBe(Object.prototype);
    expect((decoded.message as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(decoded.message).sort()).toEqual(["id", "type", "v"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("a poll answer's token never appears in a parse error", () => {
    const token = "dpn_SECRET_Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0";
    const parsed = parseWith(pollResponse, {
      status: "approved",
      nodeId: "../../etc",
      accountId: "a1",
      token,
      devices: "nope",
    });
    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain(token);
    expect(JSON.stringify(parsed)).not.toContain("SECRET");
  });
});

test("a hello may name the turns its node still has; one that does not is as before", () => {
  const hello = handshake.nodeToCloud.hello;
  const read = (extra: object) => decodeNodeToCloud(JSON.stringify({ ...hello, ...extra }));
  expect(read({ turns: ["turn1"] })).toMatchObject({ ok: true, message: { turns: ["turn1"] } });
  expect(read({})).toMatchObject({ ok: true });
  expect(read({ turns: ["not an id!"] }).ok).toBe(false);
  expect(read({ turns: Array(257).fill("turn1") }).ok).toBe(false);
});
