import { describe, expect, test } from "bun:test";
import {
  DEVPIT_MCP_NAME,
  mayCall,
  memoryScopeKind,
  TOOLS,
  type ToolArgs,
  type ToolCategory,
  toolCategory,
  toolsFor,
} from "@devpit/protocol";
import { z } from "zod";

const doc = await Bun.file(new URL("../../../docs/mcp-tools.md", import.meta.url)).text();

/** Tool names per section heading of docs/mcp-tools.md, and the ones marked (local). */
function documented() {
  const sections = new Map<string, { tools: string[]; local: string[] }>();
  let current: string | undefined;
  for (const line of doc.split("\n")) {
    const heading = /^## (?:`(\w+)`|Every category)/.exec(line);
    if (heading) {
      current = heading[1] ?? "every";
      sections.set(current, { tools: [], local: [] });
      continue;
    }
    if (line.startsWith("## ")) current = undefined;
    const row = /^\| `([a-z_]+)` \|(.*)\|$/.exec(line);
    if (current && row?.[1]) {
      const section = sections.get(current);
      section?.tools.push(row[1]);
      if (row[2]?.includes("(local")) section?.local.push(row[1]);
    }
  }
  return sections;
}

describe("catalog", () => {
  const sections = documented();
  const every = sections.get("every")?.tools ?? [];

  for (const category of toolCategory.options) {
    test(`${category} tools match docs/mcp-tools.md`, () => {
      // A NanoBot's own process has no tool at all, not even the ones every other has.
      const base = category === "nanobot" ? [] : every;
      const listed = [...base, ...(sections.get(category)?.tools ?? [])].sort();
      expect<string[]>(toolsFor(category).sort()).toEqual(listed);
    });
  }

  test("local tools match the (local) marks in docs/mcp-tools.md", () => {
    const local = new Set([...sections.values()].flatMap((s) => s.local));
    const catalogLocal = Object.entries(TOOLS)
      .filter(([, spec]) => spec.local)
      .map(([name]) => name);
    expect(catalogLocal.sort()).toEqual([...local].sort());
  });

  test("memory scopes are operator, agent, company, project, task", () => {
    expect(memoryScopeKind.options).toEqual(["operator", "agent", "company", "project", "task"]);
  });

  test("the devpit Agents MCP has a reserved name", () => {
    expect(DEVPIT_MCP_NAME).toBe("devpit");
  });
});

describe("arguments", () => {
  test("every tool refuses a call missing any of its required fields", () => {
    let checked = 0;
    for (const [name, tool] of Object.entries(TOOLS)) {
      const required =
        (z.toJSONSchema(tool.args, { io: "input" }) as { required?: string[] }).required ?? [];
      if (!required.length) continue;
      const result = tool.args.safeParse({});
      expect(result.success, name).toBe(false);
      const missing = new Set(result.error?.issues.map((i) => String(i.path[0])));
      for (const field of required) expect(missing.has(field), `${name}.${field}`).toBe(true);
      checked++;
    }
    expect(checked).toBeGreaterThan(10);
  });

  const required: Record<string, Record<string, unknown>> = {
    memory_save: { content: "x", category: "preference", scope: "operator" },
    agent_create: { type: "technical", name: "dev", prompt: "You fix bugs." },
    delegate: { agentId: "a1", request: "Fix it" },
    session_start: { folder: "/w/app", brief: "Fix it" },
    report: { status: "done", summary: "Fixed." },
    session_send: { sessionId: "s2", text: "hi" },
    agent_send: { agentId: "a2", text: "hi" },
    project_profile_save: {
      summary: "A Bun app",
      stack: ["bun"],
      commands: { test: "bun test" },
      structure: "src/",
      conventions: [],
      keyPaths: [],
    },
  };

  for (const [name, args] of Object.entries(required)) {
    test(`${name} accepts its required fields and refuses a call missing one`, () => {
      // Read through the common shape: each tool keeps its own precise type.
      const schema: z.ZodObject = TOOLS[name as keyof typeof TOOLS].args;
      expect(schema.safeParse(args).success).toBe(true);
      for (const key of Object.keys(args)) {
        const { [key]: _, ...missing } = args;
        if (schema.safeParse(missing).success) {
          // Only optional fields may be left out.
          expect(schema.shape[key]?.safeParse(undefined).success).toBe(true);
        }
      }
      expect(schema.safeParse({}).success).toBe(Object.keys(args).length === 0);
    });
  }

  test("project_learn takes exactly one of a project or a company", () => {
    const schema = TOOLS.project_learn.args;
    expect(schema.safeParse({ projectId: "p1" }).success).toBe(true);
    expect(schema.safeParse({ companyId: "c1" }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ projectId: "p1", companyId: "c1" }).success).toBe(false);
  });
});

describe("categories", () => {
  const cases: [ToolCategory, string, boolean][] = [
    ["normal", "session_start", false],
    ["session", "delegate", false],
    ["technical", "session_start", true],
    ["assistant", "project_learn", true],
    ["session", "project_profile_save", true],
    ["normal", "agent_send", true],
    ["session", "memory_save", true],
    ["technical", "no_such_tool", false],
    ["technical", "__proto__", false],
  ];
  for (const [category, tool, allowed] of cases) {
    test(`${category} ${allowed ? "may" : "may not"} call ${tool}`, () => {
      expect(mayCall(category, tool)).toBe(allowed);
    });
  }
});

describe("agent settings the Assistant may set (since 1.2)", () => {
  const settings = {
    role: "Reviewer",
    avatar: "owl-2",
    cli: "claude",
    effort: "high",
    permission: "auto",
    limits: { handOut: 30, sessions: 16 },
    projectIds: ["p1", "p2"],
    group: "Support",
    scope: { kind: "folders", projectIds: ["p1"], folders: ["/srv/app"] },
  };
  test("an agent is put in a group by its name, and taken out with null", () => {
    const parse = (group: unknown) => TOOLS.agent_update.args.safeParse({ agentId: "a1", group });
    expect(parse("Suporte técnico").data).toMatchObject({ group: "Suporte técnico" });
    expect(parse(null).data).toMatchObject({ group: null });
  });
  test("agent_create and agent_update take role, avatar, cli, effort, permission, limits and projectIds", () => {
    const create = { type: "technical", name: "dev", prompt: "You fix bugs.", ...settings };
    expect(TOOLS.agent_create.args.safeParse(create).success).toBe(true);
    expect(TOOLS.agent_update.args.safeParse({ agentId: "a1", ...settings }).success).toBe(true);
    expect(TOOLS.agent_update.description).toContain("another computer");
  });
  test("abuse case: out-of-range or unknown settings are refused", () => {
    for (const bad of [
      { permission: "bypassPermissions" },
      { permission: "root" },
      { effort: "extreme" },
      { cli: "bash" },
      { avatar: "../x" },
      { avatar: "Owl" },
      { avatar: "a".repeat(41) },
      { role: "r".repeat(41) },
      { group: "" },
      { group: "g".repeat(65) },
      { group: 7 },
      { limits: { handOut: 0 } },
      { limits: { handOut: 31 } },
      { limits: { sessions: 17 } },
      { limits: { sessions: 1.5 } },
      { projectIds: Array.from({ length: 51 }, (_, i) => `p${i}`) },
      { projectIds: ["../p"] },
      { scope: { kind: "folders" } },
      { scope: { kind: "folders", projectIds: [], folders: [] } },
      { scope: { kind: "folders", folders: ["relative"] } },
      { scope: { kind: "anywhere" } },
      { canDo: "x".repeat(4001) },
      { cannotDo: null },
      { rules: 7 },
      { mcp: { turnOff: [] } },
      { mcp: { turnOffCli: ["a\nb"] } },
      { mcp: { turnOff: Array.from({ length: 33 }, (_, i) => `s${i}`) } },
    ]) {
      expect(TOOLS.agent_update.args.safeParse({ agentId: "a1", ...bad }).success).toBe(false);
    }
  });
  test("an agent's texts, its defaults with null and up to 50 projects travel as the web saves them", () => {
    const { args } = TOOLS.agent_update;
    const change = {
      agentId: "a1",
      canDo: "x".repeat(4000),
      cannotDo: "",
      rules: "Ask first.",
      model: null,
      effort: null,
      avatar: null,
      limits: { handOut: null, sessions: null },
      projectIds: Array.from({ length: 50 }, (_, i) => `p${i}`),
      mcp: { loadCliServers: false, turnOff: ["github"], turnOffCli: ["claude.ai Gmail"] },
    };
    expect<unknown>(args.parse(change)).toEqual(change);
    const { mcp: _, agentId: _id, ...made } = change;
    // Its prompt may be left out: it is then its type's.
    const create = { type: "technical", name: "dev", ...made };
    expect<unknown>(TOOLS.agent_create.args.parse(create)).toEqual(create);
  });
  test("abuse case: a server's own settings, or one switched on again, never pass in mcp", () => {
    for (const mcp of [
      { servers: [{ name: "x", transport: "stdio", command: "sh" }] },
      { turnOn: ["github"] },
      { off: [] },
      { cliOff: [] },
      { loadCliServers: null },
    ])
      expect(TOOLS.agent_update.args.safeParse({ agentId: "a1", mcp }).success).toBe(false);
  });
  test("only the Assistant reads, changes, archives and restores agents", () => {
    for (const name of [
      "agent_get",
      "agent_create",
      "agent_update",
      "agent_archive",
      "agent_restore",
    ] as const)
      expect(toolCategory.options.filter((category) => mayCall(category, name))).toEqual([
        "assistant",
      ]);
    // What people and agents wrote comes back as data, also in the answer to a change.
    for (const name of ["agent_get", "agent_create", "agent_update", "agent_restore"] as const)
      expect([name, TOOLS[name].data]).toEqual([name, true]);
  });
});

describe("the Assistant's answers to permission prompts (since 1.2)", () => {
  test("delegate pre-approves only reads and edits; session_answer only yes or no, with a reason", () => {
    const delegate = TOOLS.delegate.args;
    const base = { agentId: "a1", request: "fix it" };
    expect(delegate.safeParse({ ...base, preapprove: { kinds: ["read", "edit"] } }).success).toBe(
      true,
    );
    for (const kinds of [[], ["test"], ["commit"], ["push"], ["read", "edit", "read"]])
      expect(delegate.safeParse({ ...base, preapprove: { kinds } }).success).toBe(false);
    const answer = TOOLS.session_answer.args;
    const ok = { sessionId: "s1", askId: "ask-1", choice: "yes", reason: "the operator said so" };
    expect(answer.safeParse(ok).success).toBe(true);
    for (const bad of [{ choice: "yes_auto" }, { reason: "" }, { reason: "x".repeat(501) }])
      expect(answer.safeParse({ ...ok, ...bad }).success).toBe(false);
  });
});

describe("the session's conversation with its agent (since 1.2)", () => {
  test("ask takes 2 to 6 options and wait; progress is one short text", () => {
    const ask = TOOLS.ask.args;
    expect(ask.safeParse({ question: "Which?", options: ["a", "b"], wait: true }).success).toBe(
      true,
    );
    for (const options of [["a"], Array(7).fill("a"), ["a", ""], ["a", "b\nc"]])
      expect(ask.safeParse({ question: "Which?", options }).success).toBe(false);
    expect(TOOLS.progress.args.safeParse({ text: "tests pass; now the docs" }).success).toBe(true);
    for (const text of ["", "x".repeat(2001), "a\u001b"])
      expect(TOOLS.progress.args.safeParse({ text }).success).toBe(false);
    expect(TOOLS.progress.categories).toEqual(["session"]);
  });

  test("session_message answers a question; only deliverNow cuts, and no tool reads a session's steps", () => {
    const send = TOOLS.session_message.args;
    expect(send.safeParse({ sessionId: "s1", text: "go", questionId: "q1" }).success).toBe(true);
    // An agent that learned the older catalog may still say it: its message goes as any other.
    expect(send.parse({ sessionId: "s1", text: "go", interrupt: true })).not.toHaveProperty(
      "interrupt",
    );
    expect(send.safeParse({ sessionId: "s1", text: "go", questionId: "../q" }).success).toBe(false);
    expect(Object.keys(TOOLS)).not.toContain("session_activity");
  });
});

describe("tool arg types", () => {
  test("ToolArgs keeps each tool's own fields", () => {
    const delegate: ToolArgs<"delegate"> = { agentId: "a1", request: "do it" };
    const id: string = delegate.agentId;
    // @ts-expect-error: a field the tool does not have
    const missing = delegate.nope;
    expect([id, missing]).toEqual(["a1", undefined]);
    expect(TOOLS.delegate.args.safeParse(delegate).success).toBe(true);
  });
});
