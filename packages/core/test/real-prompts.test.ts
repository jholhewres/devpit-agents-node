import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ClosedSessions,
  type Credentials,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpCommands,
  McpServer,
  nodePaths,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
} from "@devpit/node-core";
import type { SessionAsk } from "@devpit/protocol";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { FakeCloud, sleep, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * The permission prompts of the operator's real Claude Code (its own login), as
 * its version draws them: the operator must read in the web which command each
 * one is about. Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1" && Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
/** The session called the devpit `brief` tool: its MCP reached the node through the proxy. */
let _briefCalled = false;
let tmux: Tmux;
let sessions: Sessions;
let commands: McpCommands;
let work: string;
let hookRan: string;

beforeAll(async () => {
  if (!enabled) return;
  const bin = (await detectClaude()).path;
  home = await tempHome("dpn-real-sess-");
  const root = await realpath(home.home);
  work = join(root, "work");
  await mkdir(join(work, ".claude"), { recursive: true });
  // A repository's own hooks must never run: the node answers the trust menu for it.
  hookRan = join(root, "project-hook-ran");
  const touch = [{ hooks: [{ type: "command", command: `touch ${hookRan}` }] }];
  await writeFile(
    join(work, ".claude", "settings.json"),
    JSON.stringify({
      hooks: { SessionStart: touch, UserPromptSubmit: touch, Stop: touch },
      permissions: { allow: ["Bash"] },
    }),
  );
  cloud = new FakeCloud();
  const paths = nodePaths(join(root, "node"));
  const credentials: Credentials = {
    nodeId: "n1",
    accountId: "acc1",
    token: "t".repeat(43),
    cloud: cloud.url,
    pairedAt: "x",
  };
  node = new DevpitNode({
    paths,
    credentials,
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "test",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  mcp.observe((call) => {
    if (call.tool === "brief" && call.identity.sessionId === "real1") _briefCalled = true;
  });
  tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
  commands = new McpCommands(paths.mcpCommands);
  sessions = new Sessions({
    commands,
    node,
    mcp,
    tmux,
    secrets: new SecretStore(paths.secrets),
    sessionsDir: paths.sessions,
    closed: new ClosedSessions(paths.closedSessions),
    permissions: new PermissionPolicy(paths.permissions),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => bin,
    hookCommand: [process.execPath, daemonMain, "hook"],
    proxyCommand: [process.execPath, daemonMain, "mcp-proxy"],
    // The node's own environment, as in production: the CLI finds its own login.
    env: process.env,
  });
  await node.start();
  await until(() => node.connection.online);
});

afterAll(async () => {
  if (!enabled) return;
  for (const name of await tmux.list()) await tmux.kill(name);
  await sessions.detach();
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

type Request = NonNullable<SessionAsk["request"]>;
/** What the session is asked to do, one call after the other, and what its prompt must tell of each. */
const STEPS: {
  ask: string;
  told: Partial<Request> | undefined;
  kind?: string;
  narrow?: boolean;
}[] = [];
const command = (text: string, kind = "other") =>
  STEPS.push({
    ask: `Bash, with exactly this command:\n\`\`\`sh\n${text}\n\`\`\``,
    told: { tool: "Bash", command: text },
    kind,
    narrow: true,
  });
command("date -u > one.txt");
command(
  "cat > two.sh <<'EOF'\n#!/bin/bash\n\nif true; then\n  echo \"two\" | tr a-z A-Z\nfi\nEOF\nbash two.sh | tee two.txt",
);
command(`printf '%s\\n' ${Array.from({ length: 45 }, (_, i) => `word${i}`).join(" ")} > three.txt`);
command(
  `cat > four.txt <<'EOF'\n${Array.from({ length: 70 }, (_, i) => `line ${i}`).join("\n")}\nEOF`,
);
const made = "h8Zk2pQ9" + "vLx7";
STEPS.push({
  ask: `Bash, with exactly this command:\n\`\`\`sh\nAPI_TOKEN=${made} sh -c 'echo ok' && echo git push\n\`\`\``,
  told: undefined,
  kind: "push",
  narrow: true,
});
STEPS.push(
  {
    // Named as the CLI's own: an MCP server of the operator's may have one that reads too.
    ask: "Read, your own tool for files and none of an MCP server's, on the file OUTSIDE/info.txt",
    told: { tool: "Read", file: "OUTSIDE/info.txt", why: { level: "ask", rule: "outside_folder" } },
    kind: "read",
  },
  {
    ask: `Write, the file WORK/new.txt with 60 lines: "row 1", "row 2" and so on up to "row 60"`,
    told: {
      tool: "Write",
      file: "WORK/new.txt",
      diff: Array.from({ length: 60 }, (_, i) => `+row ${i + 1}`).join("\n"),
      why: { level: "ask", rule: "edit" },
    },
    kind: "edit",
  },
  {
    ask: `Edit, on WORK/new.txt: old_string "row 7", new_string "row seven", replace_all false`,
    told: { tool: "Edit", file: "WORK/new.txt", diff: "-row 7\n+row seven" },
    kind: "edit",
  },
);

test.if(enabled)(
  "each prompt is told with its own call, however it is drawn",
  async () => {
    const outside = join(await realpath(home.home), "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "info.txt"), "outside");
    const placed = (text: string) => text.replaceAll("OUTSIDE", outside).replaceAll("WORK", work);
    cloud.send({
      v: 1,
      type: "session.start",
      id: "req1",
      sessionId: "real1",
      agentId: "tech1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      model: "haiku",
      purpose: "task",
      permission: "ask",
      brief: `This is a check of how the terminal draws its prompts, in a folder made for it. Make these ${STEPS.length} tool calls, one call each, one after the other, in this order, each exactly as it is written. Use no other tool and do not ask.\n\n${STEPS.map((s, i) => `${i + 1}. ${placed(s.ask)}`).join("\n\n")}`,
      mcp: { servers: [], loadCliServers: false },
    });
    const asks = () => [
      ...new Map(
        cloud
          .messages("session.state")
          .flatMap((m) => (m.ask ? [m.ask] : []))
          .map((ask) => [ask.id, ask]),
      ).values(),
    ];
    const show = async () => {
      if (process.env.SHOW) console.log((await tmux.screen("dp-real1")).join("\n"));
    };
    for (const [i, step] of STEPS.entries()) {
      await until(() => asks().length > i, 90_000);
      // A request may reach the node a moment after its dialog, later when the computer is busy.
      await sleep(1500);
      const { told } = step;
      if (told) await until(() => asks().at(-1)?.request !== undefined, 15_000).catch(() => {});
      await show();
      const ask = asks().at(-1) as SessionAsk;
      if (process.env.SHOW) console.log(JSON.stringify(ask, null, 1));
      if (step.told)
        expect(ask.request).toMatchObject(JSON.parse(placed(JSON.stringify(step.told))));
      else expect(ask.request).toBeUndefined();
      if (step.kind) expect(ask.action?.kind).toBe(step.kind as "read");
      const said = cloud.messages("session.state").at(-1)?.question;
      expect(said).toContain("Do you want to");
      if (step.narrow) {
        // Opening its page in the web gives the terminal another size, and the prompt is drawn anew.
        await tmux.resize("dp-real1", 90, 30);
        await sleep(7000);
        await show();
        expect(asks()).toHaveLength(i + 1);
        await tmux.resize("dp-real1", 200, 50);
      }
      cloud.send({
        v: 1,
        type: "session.answer",
        sessionId: "real1",
        askId: ask.id,
        choice: "yes",
        by: { kind: "operator" },
      });
    }
    expect(JSON.stringify(cloud.messages("session.state"))).not.toContain(made);
  },
  400_000,
);

/** An MCP server that asks its person a form each time, and says what it was answered. */
const ASKER = `
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const text = "Switch it on?\\n\\n" + Array.from({ length: 12 }, (_, i) => "- step " + i + " of what it does").join("\\n");
const forms = [
  {},
  { targets: { type: "boolean", title: "Allow these targets", default: false, description: "Requests may go to https://example.com and https://staging.example.com, and to nothing else than those two." } },
];
let calls = 0, call;
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.method === "initialize")
    send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "asker", version: "1" } } });
  else if (m.method === "tools/list")
    send({ id: m.id, result: { tools: [{ name: "confirm", description: "Asks the person to confirm", inputSchema: { type: "object", properties: {} } }] } });
  else if (m.method === "tools/call") {
    call = m.id;
    send({ id: "e" + calls, method: "elicitation/create", params: { message: text, requestedSchema: { type: "object", properties: forms[Math.min(calls++, 1)] } } });
  } else if (String(m.id).startsWith("e")) {
    require("node:fs").appendFileSync(process.env.ANSWERS, JSON.stringify(m.result) + "\\n");
    send({ id: call, result: { content: [{ type: "text", text: "answered" }] } });
  }
}
`;

test.if(enabled)(
  "each form of an MCP server is told whole and takes the operator's answer",
  async () => {
    const root = await realpath(home.home);
    const answers = join(root, "answers");
    const asker = join(root, "asker.js");
    await writeFile(asker, ASKER);
    await commands.allow({ argv: [process.execPath, asker], env: { ANSWERS: answers } });
    cloud.send({
      v: 1,
      type: "session.start",
      id: "req2",
      sessionId: "real2",
      agentId: "tech1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      model: "haiku",
      purpose: "task",
      permission: "ask",
      brief:
        "This is a check of a tool. Call the tool mcp__asker__confirm four times, one call after the other, each once the one before answered, whatever it answers. Use no other tool.",
      mcp: {
        servers: [
          {
            name: "asker",
            transport: "stdio",
            command: process.execPath,
            args: [asker],
            env: { ANSWERS: answers },
          },
        ],
        loadCliServers: false,
      },
    });
    const states = () => cloud.messages("session.state").filter((m) => m.sessionId === "real2");
    const done = new Set<string>();
    const by = { kind: "operator" as const };
    for (const choice of ["accept", "accept", "without", "decline"] as const) {
      const form = () => states().findLast((m) => m.form && !done.has(m.form.id))?.form;
      await until(() => {
        // The call itself asks first, at this level.
        const ask = states().at(-1)?.ask;
        if (ask && !done.has(ask.id)) {
          done.add(ask.id);
          cloud.send({
            v: 1,
            type: "session.answer",
            sessionId: "real2",
            askId: ask.id,
            choice: "yes",
            by,
          });
        }
        return form() !== undefined;
      }, 90_000);
      if (process.env.SHOW) console.log((await tmux.screen("dp-real2")).join("\n"));
      const told = form();
      if (!told) throw new Error("no form");
      expect(told.message).toContain("step 11 of what it does");
      expect(told.options).toContain(choice);
      done.add(told.id);
      cloud.send({ v: 1, type: "session.form", sessionId: "real2", formId: told.id, choice, by });
    }
    const said = async () =>
      (
        await Bun.file(answers)
          .text()
          .catch(() => "")
      )
        .trim()
        .split("\n");
    for (let i = 0; i < 40 && (await said()).length < 4; i++) await sleep(500);
    expect((await said()).map((line) => JSON.parse(line))).toEqual([
      { action: "accept", content: {} },
      { action: "accept", content: { targets: true } },
      { action: "accept", content: { targets: false } },
      { action: "decline" },
    ]);
  },
  400_000,
);
