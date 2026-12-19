import { connect } from "node:net";
export const PIPE = process.platform === "win32" ? "\\\\.\\pipe\\devpit-study" : "/tmp/devpit-study.sock";
export type Said = { host: number; program: number; screen: string };
export const ask = (what: object): Promise<Said> =>
  new Promise((done, fail) => {
    const socket = connect(PIPE);
    let held = "";
    socket.setTimeout(5000, () => socket.destroy(new Error("no answer")));
    socket.on("error", fail);
    socket.on("connect", () => socket.write(`${JSON.stringify(what)}\n`));
    socket.on("data", (chunk) => {
      held += chunk;
      if (held.endsWith("\n")) { socket.end(); done(JSON.parse(held)); }
    });
  });
export async function until<T>(what: string, look: () => Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 40_000; Date.now() < end; await Bun.sleep(200)) {
    const found = await look().catch(() => undefined);
    if (found) return found;
  }
  const last = await ask({}).catch((e) => String(e));
  throw new Error(`not seen: ${what}\n${typeof last === "string" ? last : last.screen}`);
}
