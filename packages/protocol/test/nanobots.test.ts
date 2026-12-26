import { describe, expect, test } from "bun:test";
import {
  decodeCloudToNode,
  decodeNodeToCloud,
  isToolName,
  mayCall,
  missionOrderText,
  missionTool,
  missionToolsBy,
  NANOBOT_ITEMS_BYTES,
  NANOBOT_LIMITS,
  NANOBOT_PARTIAL_CHARS,
  NANOBOT_TOOLS,
  type NanobotStart,
  namedAsRead,
  TOOLS,
  toolsFor,
} from "@devpit/protocol";
import messages from "./fixtures/messages.json";

const start = messages.cloudToNode["nanobot.start"];
const done = messages.nodeToCloud["nanobot.done"];
const cloud = (more: object) => decodeCloudToNode(JSON.stringify({ ...start, ...more }));
const node = (more: object) => decodeNodeToCloud(JSON.stringify({ ...done, ...more }));

describe("NanoBots (since 1.2)", () => {
  test("fixed operations select a catalog entry but cannot supply arguments or approval", () => {
    const operation = {
      nodeId: "studio",
      action: "refresh",
      target: "index",
      revision: "b".repeat(64),
    };
    const edit = (more: object) =>
      NANOBOT_TOOLS.nanobot_edit.args.safeParse({ nanobotId: "bot", operation, ...more }).success;
    expect(edit({ limits: { seconds: 120 } })).toBe(true);
    expect(edit({ operation: { ...operation, args: ["other"] } })).toBe(false);
    expect(edit({ operation: { ...operation, target: "../other" } })).toBe(false);
    expect(edit({ approveOperation: true })).toBe(false);
    expect(edit({ limits: { maxAttempts: 4 } })).toBe(false);
    const grant = {
      ...operation,
      kind: "nanobot.operation",
      nanobotId: "bot",
      runId: "run",
      agentId: "host",
      seconds: 120,
      issuedAt: "2026-12-13T00:00:00Z",
      expiresAt: "2026-12-13T00:05:00Z",
    };
    const signed = { grant, keyId: "test", signature: "a".repeat(86) };
    expect(cloud({ operation: signed })).toMatchObject({
      ok: true,
      message: { operation: signed },
    });
    expect(
      cloud({ operation: { ...signed, grant: { ...grant, expiresAt: "2026-12-13T00:06:00Z" } } }),
    ).toMatchObject({ ok: false });
  });

  test("a run carries at most 50 items and 256 KB of them, counted in bytes", () => {
    expect(cloud({})).toMatchObject({ ok: true });
    expect(cloud({ items: Array(51).fill("x") })).toMatchObject({ ok: false });
    const letters = (n: number, letter: string) => cloud({ items: [letter.repeat(n)] });
    expect(letters(NANOBOT_ITEMS_BYTES - 4, "a")).toMatchObject({ ok: true });
    expect(letters(NANOBOT_ITEMS_BYTES - 3, "a")).toMatchObject({ ok: false });
    expect(letters(NANOBOT_ITEMS_BYTES / 2, "\u00e9")).toMatchObject({ ok: false });
  });

  test("a result's fields are plain names, so none passes for another key", () => {
    const fields = (name: string) => cloud({ fields: [{ name, about: "x" }] });
    expect(fields("due_date")).toMatchObject({ ok: true });
    for (const name of ["__proto__", "Amount", "a b", "", "9x"])
      expect(fields(name)).toMatchObject({ ok: false });
    const item = (item: object) =>
      node({ outcome: { kind: "result", summary: "", items: [item] } });
    expect(item({ amount: "1" })).toMatchObject({ ok: true });
    expect(item({ amount: 1 })).toMatchObject({ ok: false });
    expect(item({ "a b": "1" })).toMatchObject({ ok: false });
  });

  test("an outcome is a result or a question, nothing else", () => {
    expect(node({ outcome: { kind: "ask", question: "Which?", options: ["a"] } })).toMatchObject({
      ok: true,
    });
    for (const outcome of [{ kind: "run", command: "ls" }, { kind: "ask" }, "done"])
      expect(node({ outcome })).toMatchObject({ ok: false });
  });

  const services = {
    name: "composio",
    url: "https://agents.devpit.app/relay/nanobots/composio",
    token: "t".repeat(32),
    tools: ["GMAIL_FETCH_EMAILS"],
  };

  test("a run brings the tools it may use, and one without them has none", () => {
    expect(cloud({})).toMatchObject({ ok: true });
    for (const tools of [{}, { web: true }, { web: true, since: "2026-12-12T00:00:00Z" }])
      expect(cloud({ tools })).toMatchObject({ ok: true, message: { tools } });
    for (const tools of [{ web: "yes" }, { web: false }, { web: true, since: "yesterday" }])
      expect(cloud({ tools })).toMatchObject({ ok: false });
  });

  test("a run's limits stay in their range, and those left out are the node's", () => {
    expect(cloud({ limits: { calls: 5 } })).toMatchObject({ ok: true });
    expect(cloud({ limits: NANOBOT_LIMITS })).toMatchObject({ ok: true });
    for (const limits of [{ calls: 0 }, { calls: 61 }, { seconds: 601 }, { tokens: 500_001 }])
      expect(cloud({ limits })).toMatchObject({ ok: false });
  });

  test("the end of a run says what it called and which limit it came to, no more", () => {
    const calls = [{ tool: "web_search", ok: 3, failed: 1 }];
    expect(node({ reached: ["calls"], calls })).toMatchObject({ ok: true });
    expect(node({ reached: ["money"] })).toMatchObject({ ok: false });
    const told = node({ calls: [{ ...calls[0], args: { query: "private" } }] });
    expect(JSON.stringify(told)).not.toContain("private");
  });

  test("an attempt's id goes in the order and comes back at its end, and neither needs it", () => {
    const { attemptId: _, ...order } = start;
    const { attemptId: __, ...ended } = done;
    expect(cloud({})).toMatchObject({ ok: true, message: { attemptId: "attempt1" } });
    expect(node({})).toMatchObject({ ok: true, message: { attemptId: "attempt1" } });
    expect(decodeCloudToNode(JSON.stringify(order))).toMatchObject({ ok: true });
    expect(decodeNodeToCloud(JSON.stringify(ended))).toMatchObject({ ok: true });
    // A mission that called nothing says so.
    expect(node({ calls: [] })).toMatchObject({ ok: true, message: { calls: [] } });
    for (const attemptId of ["", 1, "a b", "x".repeat(129)]) {
      expect(cloud({ attemptId })).toMatchObject({ ok: false });
      expect(node({ attemptId })).toMatchObject({ ok: false });
    }
  });

  test("no session has the agents' tools, and they take nothing they do not name", () => {
    for (const [name, tool] of Object.entries(NANOBOT_TOOLS)) {
      expect(isToolName(name)).toBe(true);
      expect((tool.categories as readonly string[]).includes("session")).toBe(false);
      expect(tool.args.safeParse({ extra: 1 }).success).toBe(false);
    }
    const propose = (reads: object[]) =>
      NANOBOT_TOOLS.nanobot_propose.args.safeParse({ name: "n", instruction: "i", reads }).success;
    const read = { connectionId: "c1", tool: "GMAIL_FETCH" };
    expect(propose([read])).toBe(true);
    // Since 1.2 a NanoBot may read nothing before it runs.
    expect(propose([])).toBe(true);
    expect(
      NANOBOT_TOOLS.nanobot_propose.args.safeParse({ name: "n", instruction: "i" }).success,
    ).toBe(true);
    expect(propose(Array(5).fill(read))).toBe(true);
    expect(propose(Array(6).fill(read))).toBe(false);
    expect(propose([{ ...read, args: { q: "x".repeat(8000) } }])).toBe(false);
  });

  const agent = {
    id: "a1",
    type: "normal",
    name: "Pesquisador",
    prompt: "You research.",
    mcp: { servers: [], loadCliServers: false },
  };

  test("missions accept bounded training and exact tools; only an order can carry resolved context", () => {
    const mission = {
      skill: "Read the current report",
      restrictions: "One source only",
      memory: true,
      projectId: "project",
      files: [".claude/skills/check/SKILL.md"],
      tools: ["mcp__stats__read"],
    };
    const edit = (change: object) =>
      NANOBOT_TOOLS.nanobot_edit.args.safeParse({
        nanobotId: "bot",
        mission: { ...mission, ...change },
      }).success;
    expect(edit({})).toBe(true);
    for (const invalid of [
      { skill: "  " },
      { restrictions: "" },
      { files: ["../secret.md"] },
      { files: [".env"] },
      { projectId: undefined },
      { context: "injected" },
      { project: { folder: "/tmp" } },
      { tools: ["mcp__devpit__delegate"] },
      { tools: ["mcp__stats__*"] },
      { tools: ["Bash"] },
    ])
      expect(edit(invalid)).toBe(false);
    const order = (id: string) =>
      cloud({
        agent: {
          ...agent,
          mission: {
            ...mission,
            context: "Background",
            project: { id, name: "Shop", folder: "/shop" },
          },
        },
      });
    expect(order("project")).toMatchObject({ ok: true });
    expect(order("another")).toMatchObject({ ok: false });
  });

  test("a mission's tool may have `__` in its own name, as one behind a gateway has", () => {
    const tool = "mcp__gateway__taskboards__board_list";
    const mission = { skill: "Read", restrictions: "Read only", memory: false, files: [] };
    const asked = (name: string) =>
      NANOBOT_TOOLS.nanobot_propose.args.safeParse({
        name: "Board",
        instruction: "Tell me what moved",
        agentIds: ["owner"],
        mission: { ...mission, tools: [name] },
      }).success;
    expect(asked(tool)).toBe(true);
    expect(cloud({ agent: { ...agent, mission: { ...mission, tools: [tool] } } })).toMatchObject({
      ok: true,
      message: { agent: { mission: { tools: [tool] } } },
    });
    expect(missionTool.safeParse(`mcp__gate__mail__${"x".repeat(122)}`).success).toBe(true);
    for (const wrong of [
      "",
      "mcp__",
      "mcp__gate",
      "mcp__gate__",
      "mcp____mail__read",
      "mcp__gate__mail__",
      "mcp__gate____read",
      "mcp__gate__mail____read",
      "mcp__gate__*",
      "mcp__gate__mail__*",
      "mcp__gate__mail__read all",
      "mcp__gate__mail__read.all",
      "mcp__gate__mail__read,Bash",
      "gate__mail__read",
      `mcp__${"x".repeat(65)}__mail__read`,
      `mcp__gate__mail__${"x".repeat(123)}`,
      // The servers a mission never names, whatever comes after them.
      "mcp__devpit__mail__read",
      "mcp__run__mail__read",
      "mcp__composio__mail__read",
      "mcp__composio_x__mail__read",
    ])
      expect([wrong, asked(wrong)]).toEqual([wrong, false]);
  });

  test("behind a gateway a tool is named as a read by its own name, not by what is before it", () => {
    for (const name of ["getIssue", "list_boards", "tracker__getIssue", "a__b__list_boards"])
      expect([name, namedAsRead(`mcp__gate__${name}`)]).toEqual([name, true]);
    for (const name of [
      "createIssue",
      "tracker__createIssue",
      "search__index_rebuild",
      "get__delete",
      "tracker__get_or_create",
      "web__search",
      // Named by its thing first: nothing in it says that it only reads.
      "taskboards__board_list",
      "board_list",
    ])
      expect([name, namedAsRead(`mcp__gate__${name}`)]).toEqual([name, false]);
  });

  const tool = "mcp__gate__tracker__board_list";
  const mission = {
    skill: " Read the board ",
    restrictions: "Read only",
    memory: false,
    files: [],
    tools: [tool],
  };
  const grant = {
    kind: "nanobot.mission_tools",
    id: "grant1",
    approvalId: "approval1",
    runId: "run1",
    nanobotId: "bot1",
    agentId: "a1",
    nodeId: "n1",
    cliProfile: "default",
    tools: [tool],
    orderDigest: "a".repeat(64),
    issuedAt: "2026-12-23T00:00:00Z",
    expiresAt: "2026-12-23T00:05:00Z",
  };

  test("an approval of a mission's tools goes beside the mission, whole and short-lived", () => {
    const signed = (over: object, more: object = {}) =>
      cloud({
        agent: {
          ...agent,
          mission,
          missionTools: {
            grant: { ...grant, ...over },
            keyId: "k1",
            signature: "a".repeat(86),
            ...more,
          },
        },
      });
    expect(signed({})).toMatchObject({ ok: true, message: { agent: { missionTools: { grant } } } });
    for (const wrong of [
      { expiresAt: "2026-12-23T00:05:01Z" },
      { expiresAt: grant.issuedAt },
      { tools: [] },
      { tools: [tool, tool] },
      { tools: ["mcp__gate__*"] },
      { tools: ["mcp__gate"] },
      { kind: "nanobot.operation" },
      { cliProfile: undefined },
      { server: "gate" },
    ])
      expect([wrong, signed(wrong).ok]).toEqual([wrong, false]);
    expect(signed({}, { note: "x" }).ok).toBe(false);
    // Never inside the mission, which an agent writes.
    expect(cloud({ agent: { ...agent, mission: { ...mission, missionTools: {} } } }).ok).toBe(
      false,
    );
  });

  test("both sides get one text of an order, and any change in it another", () => {
    const { v, type, id, ...sent } = start;
    const order = { ...sent, items: [], answers: [], agent: { ...agent, mission } };
    const text = missionOrderText(order as unknown as NanobotStart);
    const got = cloud(order);
    if (!got.ok) throw new Error("not an order");
    // What the node has was read by the schema: trimmed, and with its defaults.
    expect(missionOrderText(got.message as NanobotStart)).toBe(text);
    const signed = { grant, keyId: "k1", signature: "a".repeat(86) };
    const withIt = { ...order, agent: { ...order.agent, missionTools: signed } };
    expect(missionOrderText(withIt as unknown as NanobotStart)).toBe(text);
    for (const other of [
      { instruction: "Another." },
      { model: "opus" },
      { limits: { calls: 1 } },
      { fields: [] },
      { attemptId: "attempt2" },
      { nanobot: { id: "bot2", name: "Invoices" } },
      { agent: { ...order.agent, mission: { ...mission, skill: "Another" } } },
      { agent: { ...order.agent, mcp: { servers: [], loadCliServers: true } } },
      { agent: { ...order.agent, cliProfiles: ["work"] } },
    ])
      expect(missionOrderText({ ...order, ...other } as unknown as NanobotStart)).not.toBe(text);
  });

  test("a mission's tools are told apart but those of the profile's own servers", () => {
    const tools = ["mcp__notes__save", "mcp__gate__getUser", tool, tool, "mcp__gate__salvar"];
    expect(missionToolsBy(tools, ["notes"])).toEqual({
      read: ["mcp__gate__getUser"],
      ask: [tool],
      never: ["mcp__gate__salvar"],
    });
  });

  test("an agent's run carries its agent, its MCP and only the chosen connections", () => {
    const connections = [{ name: "composio", url: services.url, token: services.token }];
    expect(cloud({ agent })).toMatchObject({ ok: true, message: { agent } });
    expect(cloud({ items: [], agent: { ...agent, connections } })).toMatchObject({ ok: true });
    expect(
      cloud({ agent: { ...agent, scope: { kind: "folders", folders: ["/srv/x"] } } }),
    ).toMatchObject({ ok: true });
    for (const wrong of [
      { ...agent, type: "session" },
      { ...agent, name: "" },
      { ...agent, prompt: "x".repeat(32_001) },
      { ...agent, connections: Array(5).fill(connections[0]) },
      { ...agent, mcp: { servers: [{ name: "devpit", transport: "http", url: services.url }] } },
    ])
      expect(cloud({ agent: wrong })).toMatchObject({ ok: false });
    // Items with it are refused by the node, which says why: a message that cannot be read is never answered.
    expect(cloud({ agent, items: ["x"] })).toMatchObject({ ok: true });
  });

  test("an agent's run may end unable, or stopped with the end of what it wrote", () => {
    expect(node({ outcome: { kind: "unable", reason: "The site needs a login." } })).toMatchObject({
      ok: true,
    });
    expect(node({ outcome: { kind: "unable" } })).toMatchObject({ ok: false });
    const partial = "x".repeat(NANOBOT_PARTIAL_CHARS);
    expect(node({ status: "cancelled", outcome: undefined, partial })).toMatchObject({
      ok: true,
      message: { partial },
    });
    expect(node({ status: "cancelled", partial: `${partial}x` })).toMatchObject({ ok: false });
  });

  test("a NanoBot's own process sees no tool at all, memory included", () => {
    expect(toolsFor("nanobot")).toEqual([]);
    for (const name of Object.keys(TOOLS)) expect(mayCall("nanobot", name)).toBe(false);
  });

  test("the NanoBot tools take what each needs and nothing else", () => {
    const { nanobot_run, nanobot_stop, nanobot_runs, nanobot_edit, nanobot_archive } =
      NANOBOT_TOOLS;
    expect(nanobot_run.args.safeParse({ nanobotId: "n1" }).success).toBe(true);
    expect(
      nanobot_run.args.safeParse({ nanobotId: "n1", at: "2026-12-14T09:00:00-03:00" }).success,
    ).toBe(true);
    expect(nanobot_run.args.safeParse({ nanobotId: "n1", at: "tomorrow" }).success).toBe(false);
    expect(nanobot_stop.args.safeParse({ runId: "r1" }).success).toBe(true);
    expect(nanobot_runs.args.safeParse({ nanobotId: "n1" }).success).toBe(true);
    expect(nanobot_archive.args.safeParse({ nanobotId: "n1" }).success).toBe(true);
    expect(nanobot_edit.args.safeParse({ nanobotId: "n1", enabled: false }).success).toBe(true);
    expect(nanobot_edit.args.safeParse({ nanobotId: "n1", rhythm: null }).success).toBe(true);
    expect(
      nanobot_edit.args.safeParse({ nanobotId: "n1", connectionIds: ["a", "b", "c", "d", "e"] })
        .success,
    ).toBe(false);
    const propose = NANOBOT_TOOLS.nanobot_propose.args;
    expect(propose.safeParse({ name: "n", instruction: "i", connectionIds: ["c1"] }).success).toBe(
      true,
    );
  });
});
