import type { DevpitNode, Logger } from "@devpit/node-core";
import type { CommandContext } from "./context.ts";

/** Starts what the node runs besides its connection; returns how to stop it. */
export async function features(
  _node: DevpitNode,
  _ctx: CommandContext,
  _logger: Logger,
): Promise<() => Promise<void>> {
  return async () => {};
}
