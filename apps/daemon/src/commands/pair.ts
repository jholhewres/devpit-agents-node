import { parseArgs } from "node:util";
import type { Command } from "../context.ts";
import { pairNode, unpairNode } from "../pairing.ts";
import { portOf, serveScreen } from "./screen.ts";
import { commandFor } from "./service.ts";

export const pairCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({
    args,
    options: {
      cloud: { type: "string" },
      name: { type: "string" },
      force: { type: "boolean", default: false },
      // Pairing already only prints the code and its link: the flag says so in a script.
      code: { type: "boolean", default: false },
      // Also serves the local page, where the same code shows and the settings are.
      screen: { type: "boolean", default: false },
      open: { type: "boolean", default: false },
      port: { type: "string" },
    },
  });
  if (values.screen || values.open) {
    if (values.force) {
      ctx.err("To pair again from the page, unpair first: it has a button, or devpit-node unpair.");
      return 2;
    }
    return serveScreen(
      ctx,
      {
        port: portOf(values.port),
        open: values.open,
        onCode: (code, uri) => {
          ctx.out(`Your pairing code: ${code}`);
          ctx.out(`Approve it, from any device, at ${uri}`);
        },
        onPaired: (nodeId) => ctx.out(`Paired as node ${nodeId}.`),
        onPairError: (message) => ctx.err(message),
      },
      (screen) => screen.pair({ cloud: values.cloud, name: values.name }),
    );
  }
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  try {
    const result = await pairNode(ctx, {
      ...values,
      signal: controller.signal,
      onCode: (code) => {
        ctx.out(`Your pairing code: ${code.userCode}`);
        ctx.out(
          `Approve it, from any device, at ${code.verificationUriComplete ?? code.verificationUri}`,
        );
        ctx.out(`Waiting for approval (expires in ${Math.round(code.expiresIn / 60)} min)...`);
      },
    });
    if (!result.ok) {
      ctx.err(result.message);
      return 1;
    }
    if (result.warning) ctx.err(result.warning);
    ctx.out(`Paired as node ${result.credentials.nodeId}.`);
    ctx.out(
      `A running service takes it up by itself. Otherwise: ${commandFor(ctx.nodeEnv)} service install`,
    );
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
  }
};

export const unpairCommand: Command = async (args, ctx) => {
  parseArgs({ args, options: {} });
  const result = await unpairNode(ctx);
  if (!result) {
    ctx.err("This node is not paired.");
    return 1;
  }
  ctx.out(
    `Unpaired${result.nodeId ? ` (node ${result.nodeId})` : ""}: its token and key are deleted here, and ${result.sessions} session(s) ended.`,
  );
  if (result.running)
    ctx.err("A node is still running with that pairing. Stop it: it can still open sessions.");
  if (!result.revoked) {
    ctx.err(
      `Its token was not revoked in devpit Agents: ${result.reason}. Revoke this computer there too, under Computers.`,
    );
  }
  return 0;
};
