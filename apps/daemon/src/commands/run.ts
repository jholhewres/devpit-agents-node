import { parseArgs } from "node:util";
import {
  cloudEndpoint,
  DevpitNode,
  isAlive,
  loadCredentials,
  readRuntimeState,
  streamLogger,
} from "@devpit/node-core";
import type { Command } from "../context.ts";
import { features } from "../features.ts";
import { holdInstance } from "../instance.ts";
import { defaultName, nodeArch, nodeOs } from "../platform.ts";
import { VERSION } from "../version.ts";

export const runCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({
    args,
    options: { debug: { type: "boolean", default: false } },
  });
  const credentials = await loadCredentials(ctx.paths);
  if (!credentials) {
    ctx.err("This node is not paired yet. Run `devpit-node pair --cloud URL` first.");
    return 1;
  }
  // The token goes only to the cloud it was paired with; another named cloud means pairing again.
  const named = ctx.env.DEVPIT_NODE_CLOUD || ctx.config.cloud;
  if (named && cloudEndpoint(named).ws !== credentials.cloud) {
    ctx.err(
      `This node is paired with ${credentials.cloud}, not ${cloudEndpoint(named).ws}. To move it, run: devpit-node pair --cloud ${named} --force`,
    );
    return 1;
  }
  const instance = await holdInstance(ctx.paths.home);
  if (instance === "held") {
    ctx.err(`A node is already running for ${ctx.paths.home}.`);
    return 1;
  }
  if (instance === "unsupported") {
    // A home path too long for a socket: the state file's pid is the only sign.
    const previous = await readRuntimeState(ctx.paths.state);
    if (
      previous &&
      previous.pid !== process.pid &&
      previous.connection !== "stopped" &&
      isAlive(previous.pid)
    ) {
      ctx.err(`A node may already be running for ${ctx.paths.home} (pid ${previous.pid}).`);
      return 1;
    }
  }
  const endpoint = cloudEndpoint(credentials.cloud);
  const logger = streamLogger(undefined, values.debug ? "debug" : "info");
  const node = new DevpitNode({
    paths: ctx.paths,
    credentials,
    url: endpoint.ws,
    version: VERSION,
    os: nodeOs(),
    arch: nodeArch(),
    defaultName: ctx.config.name ?? defaultName(),
    logger,
  });
  const stopFeatures = await features(node, ctx, logger);
  await node.start();
  logger.info("devpit-node running", { cloud: endpoint.ws, home: ctx.paths.home });

  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  logger.info("stopping");
  await stopFeatures();
  await node.stop();
  if (instance !== "unsupported") await instance.release();
  return 0;
};
