// The real Claude Code, not logged in: its first screen, through the same host.
import { join } from "node:path";
import { ask, until } from "./ask.ts";
const path = Bun.which("claude");
if (!path) throw new Error("no claude");
const node = Bun.spawn([process.execPath, join(import.meta.dir, "node.ts"), path], { stdout: "ignore", stderr: "inherit" });
const first = await until("its first screen", async () => { const s = await ask({}); return /theme|style|Welcome/i.test(s.screen) && s; });
console.log(first.screen);
await ask({ write: "\r" });
const next = await until("the next screen", async () => { const s = await ask({}); return s.screen !== first.screen && /log ?in|account|subscription|security/i.test(s.screen) && s; });
console.log("---- after Enter\n" + next.screen);
await ask({ end: true });
node.kill();
process.exit(0);
