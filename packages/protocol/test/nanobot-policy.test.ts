import { expect, test } from "bun:test";
import { missionTool, namedAsRead } from "../src/index.ts";

test("a mission's tool may have __ in its own name; devpit's, a connection's and half names may not", () => {
  for (const name of ["mcp__tracker__getIssue", "mcp__hub__tracker__get_issue"])
    expect(missionTool.safeParse(name).success).toBe(true);
  for (const [name, why] of [
    ["mcp__hub", "exact name"],
    ["mcp__hub____get", "exact name"],
    ["mcp__devpit__hub__get", "no mission may use"],
    ["mcp__composio__hub__get", "no mission may use"],
  ] as const)
    expect(missionTool.safeParse(name).error?.issues[0]?.message).toContain(why);
});

test("of a name with __, the last part must read and none before it may write", () => {
  for (const name of ["mcp__tracker__getIssue", "mcp__hub__tracker__list_issues"])
    expect(namedAsRead(name)).toBe(true);
  for (const name of [
    "mcp__hub__tracker__create_issue",
    "mcp__hub__get__delete_issue",
    "mcp__hub__delete__get_issue",
    "mcp__hub__web__fetch",
    "mcp__tracker__get_url",
  ])
    expect(namedAsRead(name)).toBe(false);
});
