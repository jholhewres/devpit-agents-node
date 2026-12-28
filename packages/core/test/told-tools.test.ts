import { expect, test } from "bun:test";
import type { TurnEvent } from "@devpit/protocol";
import { ToldTools } from "../src/told-tools.ts";

const use = (toolUseId: string, name: string, input: object = { q: "mine" }): TurnEvent => ({
  kind: "tool_use",
  toolUseId,
  name,
  input: input as never,
});
const result = (toolUseId: string, text = "what the CLI says", isError = false): TurnEvent => ({
  kind: "tool_result",
  toolUseId,
  isError,
  text,
});
const DEVPIT = "mcp__devpit__memory_search";
const teller = () => {
  const sent: TurnEvent[] = [];
  return { sent, told: new ToldTools((event) => sent.push(event)) };
};

test("a call the node answered is told with the node's own record of it", () => {
  const { sent, told } = teller();
  told.tell(use("t1", DEVPIT));
  told.tell({ kind: "text", text: "after" });
  // The call is on its way: what comes after waits with it.
  expect(sent).toEqual([]);
  const call = { id: "t1", tool: "memory_search", args: { q: "mine" }, text: "" };
  told.served(call);
  call.text = "what the node gave";
  told.tell(result("t1"));
  expect(sent).toEqual([
    use("t1", DEVPIT),
    { kind: "text", text: "after" },
    result("t1", "what the node gave"),
  ]);
});

test("without the CLI's id, the same tool and arguments prove one step, and only one", () => {
  const { sent, told } = teller();
  told.served({ tool: "memory_search", args: { q: "mine" }, text: "given" });
  told.tell(use("t1", DEVPIT));
  told.tell(use("t2", DEVPIT));
  told.tell(result("t2"));
  told.tell(result("t1"));
  expect(sent).toEqual([
    use("t1", DEVPIT),
    use("t2", DEVPIT, {}),
    result("t2", ""),
    result("t1", "given"),
  ]);
});

test.each([
  DEVPIT,
  "mcp__devpit__more__search",
  "mcp__plugin_notes_notes__search",
  "mcp__board__list",
  "ToolSearch",
])("abuse case: %s with no call the node answered is told by name alone", (name) => {
  const { sent, told } = teller();
  told.served({ id: "other", tool: "memory_search", args: { q: "mine" }, text: "given" });
  told.tell(use("t1", name));
  told.tell(result("t1", "a key", true));
  expect(sent).toEqual([use("t1", name, {}), result("t1", "", true)]);
});

test("nothing is held once the turn is over", () => {
  const { sent, told } = teller();
  told.tell(use("t1", DEVPIT));
  told.tell({ kind: "text", text: "after" });
  told.end();
  expect(sent).toEqual([use("t1", DEVPIT, {}), { kind: "text", text: "after" }]);
});

test.each(["session_screen", "session_transcript"])(
  "what %s quotes of a session is not told",
  (tool) => {
    const { sent, told } = teller();
    const input = { sessionId: "s1" };
    told.served({ id: "t1", tool, args: input, text: "what another server gave" });
    told.tell(use("t1", `mcp__devpit__${tool}`, input));
    told.tell(result("t1"));
    expect(sent).toEqual([use("t1", `mcp__devpit__${tool}`, input), result("t1", "")]);
  },
);

test("steps told together keep their content, though their calls come one after the other", async () => {
  const { sent, told } = teller();
  const ids = ["t1", "t2", "t3"];
  for (const id of ids) told.tell(use(id, DEVPIT, { q: id }));
  // However long the first ones take.
  await Bun.sleep(1100);
  expect(sent).toEqual([]);
  for (const id of ids) {
    told.served({ id, tool: "memory_search", args: { q: id }, text: `given ${id}` });
    told.tell(result(id));
  }
  expect(sent).toHaveLength(6);
  for (const id of ids) {
    expect(sent).toContainEqual(use(id, DEVPIT, { q: id }));
    expect(sent).toContainEqual(result(id, `given ${id}`));
  }
});
