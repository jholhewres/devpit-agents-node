import { join } from "node:path";

/** Where a session keeps its temporary files: Claude Code's own, and its commands'. */
export const tempOf = (dir: string) => join(dir, "tmp");
export const cliTempOf = (dir: string) => join(dir, "tmp", "cli");
