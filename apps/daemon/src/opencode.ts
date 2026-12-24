import { AcpCli, OPENCODE, SecretStore } from "@devpit/node-core";
import type { CommandContext } from "./context.ts";
import { pinnedCommand } from "./install.ts";

/** OpenCode as agents may run on it on this computer. */
export const openCodeOf = ({ env, paths }: CommandContext) =>
  new AcpCli(OPENCODE, {
    env,
    runDir: paths.run,
    closeIn: pinnedCommand("closed-cli"),
    secrets: () => new SecretStore(paths.secrets).names(),
  });
