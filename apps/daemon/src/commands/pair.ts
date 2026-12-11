import { parseArgs } from "node:util";
import { loadCredentials, pair, resolveCloud, SettingsStore } from "@devpit/node-core";
import type { Command } from "../context.ts";
import { defaultName, nodeArch, nodeOs } from "../platform.ts";
import { VERSION } from "../version.ts";

export const pairCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({
    args,
    options: {
      cloud: { type: "string" },
      name: { type: "string" },
      force: { type: "boolean", default: false },
      // Pairing already only prints the code and its link: the flag says so in a script.
      code: { type: "boolean", default: false },
    },
  });
  // --force pairs again whatever is stored, even a credentials file that no longer loads.
  let existing: Awaited<ReturnType<typeof loadCredentials>>;
  if (!values.force) {
    try {
      existing = await loadCredentials(ctx.paths);
    } catch (error) {
      ctx.err(`${(error as Error).message}. Use --force to pair this node again.`);
      return 1;
    }
  }
  if (existing) {
    ctx.err(`This node is already paired (node ${existing.nodeId}). Use --force to pair it again.`);
    return 1;
  }
  const endpoint = resolveCloud(values.cloud, ctx.env, ctx.config, ctx.nodeEnv);
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  try {
    const result = await pair({
      endpoint,
      paths: ctx.paths,
      name: values.name ?? ctx.config.name ?? defaultName(),
      version: VERSION,
      os: nodeOs(),
      arch: nodeArch(),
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
    if (values.name) {
      // Pairing already succeeded: a settings file that cannot take the name only warns.
      try {
        const settings = new SettingsStore(ctx.paths.settings);
        await settings.load();
        await settings.setName(values.name);
      } catch (error) {
        ctx.err(`Paired, but the name was not saved: ${(error as Error).message}`);
      }
    }
    ctx.out(`Paired as node ${result.credentials.nodeId}.`);
    const self = ctx.nodeEnv === "prod" ? "devpit-node" : `devpit-node --env ${ctx.nodeEnv}`;
    ctx.out(`A running service takes it up by itself. Otherwise: ${self} service install`);
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
  }
};
