import { expect, test } from "bun:test";
import { DEVPIT_MCP_NAME, mcpProfile } from "@devpit/protocol";

// Claude Code names a server's tool mcp__<server>__<tool> and reads the server back as the part
// after the first "__"; a policy that trusts tools starting with mcp__devpit__ reads it the same.
const readsAsDevpit = (tool: string) =>
  tool.split("__")[1] === DEVPIT_MCP_NAME || tool.startsWith(`mcp__${DEVPIT_MCP_NAME}__`);

test("item4-h5: no profile server's tools read as the devpit Agents MCP's", () => {
  const shadowing = ["devpit__memory", "devpit__", "devpit_"].filter(
    (name) =>
      mcpProfile.safeParse({
        servers: [{ name, transport: "http", url: "https://a.example/mcp" }],
      }).success && readsAsDevpit(`mcp__${name}__run`),
  );
  expect(
    shadowing.length,
    "devflow-hole item4-h5: profile server name lands in the devpit MCP namespace",
  ).toBe(0);
});
