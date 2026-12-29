import { parseArgs } from "node:util";
import type { Command, CommandContext } from "../context.ts";
import { pairNode, unpairNode } from "../pairing.ts";
import { openLink, portOf, serveScreen } from "./screen.ts";
import { commandFor } from "./service.ts";

/** Over ssh the browser would open where nobody sits; on Linux without a desktop, in a terminal nobody sees. */
const hasDesktop = ({ env }: CommandContext) =>
  !env.SSH_CONNECTION &&
  (process.platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY));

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
      // Opens the link in the browser, its code filled in.
      open: { type: "boolean", default: false },
      port: { type: "string" },
    },
  });
  // The Windows installer starts this with no window: there the local page says the code.
  if (values.screen || (values.open && (values.port || process.platform === "win32"))) {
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
        const link = code.verificationUriComplete ?? code.verificationUri;
        ctx.out(`Approve it, from any device, at ${link}`);
        if (values.open && !(hasDesktop(ctx) && openLink(ctx, link)))
          ctx.out("No browser to open here: use the link.");
        else if (values.open) ctx.out("The page opens in your browser: type this code there.");
        ctx.out(`Waiting for approval (expires in ${Math.round(code.expiresIn / 60)} min)...`);
      },
    });
    if (!result.ok) {
      ctx.err(result.message);
      return 1;
    }
    if (result.warning) ctx.err(result.warning);
    ctx.out(`Paired as node ${result.credentials.nodeId}.`);
    if (result.cliServers)
      ctx.out(
        `Your agents may use the MCP servers of your Claude Code${result.cliSkills ? " and read its skills" : ""}. To turn that off: ${commandFor(ctx.nodeEnv)} mcp cli-servers deny\ndevpit Agents gets the name, type, origin and state of these servers, the names of their tools and of the skills and skill files that are read, and what a call you have to approve carries. The node does not send their addresses, their keys or the text of the skills, but an agent may quote what it read in an answer, and a session may show it on its screen.`,
      );
    ctx.out(
      `A running service takes it up by itself. Otherwise: ${commandFor(ctx.nodeEnv)} service install`,
    );
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
  }
};

const STILL_RUNNING =
  "A node is still running with that pairing. Stop it: it can still open sessions.";

export const unpairCommand: Command = async (args, ctx) => {
  parseArgs({ args, options: {} });
  ctx.out("Unpairing: a running node stops first, which takes a few seconds.");
  const { ended, sessions, unsure, still, running } = await unpairNode(ctx);
  if (unsure)
    ctx.err(
      `${unsure} session(s) may not have ended: ${still ? `these processes still run: ${still}` : "tmux does not answer"}. Run this again.`,
    );
  if (!ended) {
    ctx.err(
      `This node is not paired.${sessions ? ` ${sessions} session(s) it had left were ended.` : ""}`,
    );
    if (running) ctx.err(STILL_RUNNING);
    return 1;
  }
  ctx.out(
    `Unpaired${ended.nodeId ? ` (node ${ended.nodeId})` : ""}: its token and key are deleted here, and ${sessions} session(s) ended.`,
  );
  if (running) ctx.err(STILL_RUNNING);
  if (!ended.revoked) {
    ctx.err(
      `Its token was not revoked in devpit Agents: ${ended.reason}. Revoke this computer there too, under Computers.`,
    );
  }
  return 0;
};
