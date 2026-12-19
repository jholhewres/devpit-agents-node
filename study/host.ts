// Holds one session: its program in a pseudo-terminal, its screen, and a pipe the node talks through.
import { createServer } from "node:net";
import xterm from "@xterm/headless";
const [pipe = "", ...command] = process.argv.slice(2);
const screen = new xterm.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
const proc = Bun.spawn(command, {
  terminal: { cols: 120, rows: 40, data: (_, data) => screen.write(data) },
});
// What the program asks of its terminal (where the cursor is, which one it is) is answered by the screen.
screen.onData((text) => proc.terminal?.write(text));
const lines = () =>
  Array.from({ length: screen.rows }, (_, i) =>
    screen.buffer.active.getLine(screen.buffer.active.viewportY + i)?.translateToString(true) ?? "",
  ).join("\n").trimEnd();
createServer((socket) => {
  let held = "";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    held += chunk;
    for (let at = held.indexOf("\n"); at >= 0; at = held.indexOf("\n")) {
      const ask = JSON.parse(held.slice(0, at));
      held = held.slice(at + 1);
      if (ask.write) proc.terminal?.write(ask.write);
      if (ask.size) { proc.terminal?.resize(ask.size[0], ask.size[1]); screen.resize(ask.size[0], ask.size[1]); }
      if (ask.end) proc.kill("SIGKILL");
      socket.write(`${JSON.stringify({ host: process.pid, program: proc.pid, screen: lines() })}\n`);
    }
  });
}).listen(pipe);
await proc.exited;
process.exit(0);
