import { describe, expect, test } from "bun:test";
import { actionState, decodeCloudToNode, decodeNodeToCloud } from "@devpit/protocol";
import messages from "./fixtures/messages.json" with { type: "json" };

const ask = messages.cloudToNode["action.ask"];
const cloud = (message: object) => decodeCloudToNode(JSON.stringify(message)).ok;

describe("what only the person can do (since 1.2)", () => {
  test("a key is of an http server of the profile, a service or a login", () => {
    const http = { name: "dns", transport: "http", url: "https://mcp.example.com/mcp" };
    const stdio = { name: "dns", transport: "stdio", command: "dns" };
    expect(cloud({ ...ask, wanted: { kind: "secret", server: http, key: "DNS_KEY" } })).toBe(true);
    expect(cloud({ ...ask, wanted: { kind: "secret", server: stdio, key: "DNS_KEY" } })).toBe(
      false,
    );
    expect(cloud({ ...ask, wanted: { kind: "login", cli: "claude" } })).toBe(true);
    expect(cloud({ ...ask, wanted: { kind: "steps" } })).toBe(false);
  });

  test("abuse case: nothing that says how one stands has room for a value", () => {
    const { v, type } = messages.nodeToCloud["action.state"];
    expect(Object.keys(actionState.shape).sort()).toEqual([
      ...["actionId", "fault", "id", "re", "state", "type", "v"],
    ]);
    const decoded = decodeNodeToCloud(
      JSON.stringify({ v, type, actionId: "a", state: "done", value: "made-up-key" }),
    );
    expect(JSON.stringify(decoded)).not.toContain("made-up-key");
    expect(cloud({ ...messages.cloudToNode["action.drop"], key: false })).toBe(false);
  });
});
