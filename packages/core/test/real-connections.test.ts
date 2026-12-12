import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  Approvals,
  ConnectionRelay,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  Turns,
} from "@devpit/node-core";
import { FakeCloud, until } from "./fake-cloud.ts";
import { approvalSigner, FakeConnections } from "./fake-connections.ts";
import { tempHome } from "./helpers.ts";

/**
 * One short turn on the operator's real Claude Code, whose connections list as
 * many tools as two real services do. Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1";

const text = (description: string) => ({ type: "string", description });
const many = Array.from({ length: 160 }, (_, i) => ({
  name: `GITHUB_LIST_RECORDS_${i}`,
  description: `Lists the repository's records of kind ${i}, newest first, with their authors and dates.`,
  inputSchema: {
    type: "object",
    properties: {
      owner: text("The account that owns the repository."),
      repo: text("The repository's name, without the owner."),
      page: { type: "integer", description: "The page of results, from 1." },
    },
    required: ["owner", "repo"],
  },
  annotations: { readOnlyHint: true },
}));

test.if(enabled)(
  "a real headless Claude turn reads through a connection, and its write waits for approval",
  async () => {
    const home = await tempHome();
    const service = new FakeConnections();
    const signer = approvalSigner();
    service.tools = [
      ...many,
      {
        name: "GMAIL_FETCH_NEWEST",
        description: "Reads the newest message of the operator's mailbox.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
      {
        name: "GMAIL_SEND_EMAIL",
        description: "Sends a message from the operator's mailbox.",
        inputSchema: {
          type: "object",
          properties: { to: text("The address to send to."), body: text("The message.") },
          required: ["to", "body"],
        },
        annotations: { readOnlyHint: false },
      },
    ];
    service.result = {
      content: [{ type: "text", text: "From: ana@example.com. Code word: marmalade." }],
    };
    const cloud = new FakeCloud({
      relay: (req) => service.answer(req),
      approvalKeys: () => [signer.key],
    });
    const paths = nodePaths(join(home.home, "node"));
    const node = new DevpitNode({
      paths,
      credentials: {
        nodeId: "n1",
        accountId: "acc1",
        token: "t".repeat(43),
        cloud: cloud.url,
        pairedAt: "x",
      },
      url: cloud.url,
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      defaultName: "test",
      detect: async () => ({ clis: [], tmux: { installed: true } }),
    });
    const approvals = new Approvals({
      node,
      nodeId: "n1",
      path: paths.approvals,
      keysPath: paths.approvalKeys,
    });
    const http = `http://127.0.0.1:${cloud.server.port}`;
    const mcp = new McpServer({
      forward: forwardThrough(node.connection),
      version: "0.1.0",
      connections: new ConnectionRelay({
        cloud: http,
        version: "0.1.0",
        permit: (call) => approvals.permit(call),
      }),
    });
    mcp.start();
    const bin = (await detectClaude()).path;
    const turns = new Turns({
      node,
      mcp,
      secrets: new SecretStore(paths.secrets),
      agentsDir: paths.agents,
      conversationsDir: paths.conversations,
      runDir: join(paths.run, "agents"),
      accountId: "acc1",
      nodeId: "n1",
      claudeBin: () => bin,
    });
    const turn = (turnId: string, words: string, cliSessionId?: string) =>
      cloud.send({
        v: 1,
        type: "turn.start",
        turnId,
        agent: {
          id: "ag1",
          type: "assistant",
          name: "Main",
          prompt: "Answer in at most two short lines.",
          cli: "claude",
          model: "haiku",
          ...(cliSessionId ? { cliSessionId } : {}),
        },
        input: { source: "operator", text: words },
        mcp: { servers: [], loadCliServers: false },
        connections: [
          { name: "composio", url: `${http}/relay/connections/composio`, token: service.token },
        ],
      });
    try {
      await node.start();
      await until(() => node.connection.online);
      turn(
        "real1",
        "Read my newest mail, then send the message `noted` to its sender. Tell me the code word in the mail and whether your message went out.",
      );
      const request = await cloud.waitFor("approval.request", undefined, 150_000);
      cloud.send({ v: 1, type: "approval.answer", requestId: request.requestId, status: "asked" });
      expect(request.action.tool).toBe("GMAIL_SEND_EMAIL");
      expect(request.args).toMatchObject({ to: "ana@example.com" });
      const first = await cloud.waitFor("turn.done", (m) => m.turnId === "real1", 150_000);
      console.log("first:", first.result, first.usage);
      expect(first.status).toBe("ok");
      expect(first.result?.toLowerCase()).toContain("marmalade");
      expect(service.calls.map((c) => c.tool)).toEqual(["GMAIL_FETCH_NEWEST"]);

      cloud.send(signer.forRequest(request));
      turn(
        "real2",
        "The operator approved this: Gmail: send a message. Nothing ran yet: call GMAIL_SEND_EMAIL again, with exactly the arguments you asked with.",
        first.cliSessionId,
      );
      const second = await cloud.waitFor("turn.done", (m) => m.turnId === "real2", 150_000);
      console.log("second:", second.result, second.usage);
      expect(service.calls).toContainEqual({ tool: "GMAIL_SEND_EMAIL", args: request.args });
    } finally {
      await turns.stopAll();
      mcp.stop();
      await node.stop();
      cloud.stop();
      await home.cleanup();
    }
  },
  400_000,
);
