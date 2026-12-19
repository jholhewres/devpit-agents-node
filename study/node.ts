// Stands for the node: starts the session's host when there is none, then only stays up.
import { join } from "node:path";
import { ask, PIPE } from "./ask.ts";
const command = process.argv.slice(2);
if (!(await ask({}).catch(() => undefined))) {
  Bun.spawn([process.execPath, join(import.meta.dir, "host.ts"), PIPE, ...command], {
    detached: true, windowsHide: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
  }).unref();
}
await Bun.write(join(import.meta.dir, "node.pid"), String(process.pid));
setInterval(() => {}, 60_000);
