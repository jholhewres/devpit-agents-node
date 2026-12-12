import type { Logger } from "@devpit/node-core";

const WHAT = "other accounts on this computer could read this file; it is now closed to them";
const ADVICE =
  "if someone else uses this computer, replace what it holds (for credentials.json: pair again with --force)";

/** Says in the log that a file with a secret was open to other accounts, who may have read it. */
export const warnExposed = (logger: Logger) => (path: string) =>
  logger.warn(WHAT, { path, advice: ADVICE });

/** The same, for a command: whichever reads the file first is the one that can say it. */
export const sayExposed = (say: (line: string) => void) => (path: string) =>
  say(`${path}: ${WHAT}; ${ADVICE}.`);
