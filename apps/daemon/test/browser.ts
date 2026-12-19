import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The Chrome this computer has, if any; GitHub's runners come with one. */
export const CHROME = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
  .map((name) => Bun.which(name))
  .find(Boolean);

export type Tab = {
  /** What an expression gives in the page; a promise is waited for. */
  read<T>(expression: string): Promise<T>;
  /** Types as a person does: each key goes down, and up. */
  type(text: string): Promise<void>;
  press(key: "Enter" | "Tab"): Promise<void>;
  close(): Promise<void>;
};

const KEYS = { Enter: { code: 13, text: "\r" }, Tab: { code: 9, text: "" } };

/** A page in a browser of its own, with a profile that goes with it. */
export async function browse(url: string): Promise<Tab> {
  const profile = await mkdtemp(join(tmpdir(), "devpit-chrome-"));
  const proc = Bun.spawn(
    [
      CHROME as string,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const close = async () => {
    proc.kill("SIGKILL");
    await proc.exited;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    let said = "";
    let address: string | undefined;
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      said += decoder.decode(chunk, { stream: true });
      address = /DevTools listening on (ws:\S+)/.exec(said)?.[1];
      if (address) break;
    }
    if (!address) throw new Error(`Chrome did not start: ${said.slice(0, 500)}`);
    const socket = new WebSocket(address);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error("Chrome did not answer"));
    });
    let last = 0;
    type Answer = { id?: number; result?: unknown; error?: { message: string } };
    const waiting = new Map<number, (answer: Answer) => void>();
    socket.onmessage = (event) => {
      const answer = JSON.parse(String(event.data)) as Answer;
      if (answer.id) waiting.get(answer.id)?.(answer);
    };
    const send = <T>(method: string, params: object, sessionId?: string) =>
      new Promise<T>((resolve, reject) => {
        const id = ++last;
        waiting.set(id, ({ result, error }) => {
          waiting.delete(id);
          if (error) reject(new Error(`${method}: ${error.message}`));
          else resolve(result as T);
        });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url });
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const key = async (name: string, code: number, text: string) => {
      const pressed = { key: name, windowsVirtualKeyCode: code };
      const down = { type: text ? "keyDown" : "rawKeyDown", ...pressed, text };
      await send("Input.dispatchKeyEvent", down, sessionId);
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...pressed }, sessionId);
    };
    return {
      async read<T>(expression: string) {
        const { result, exceptionDetails } = await send<{
          result: { value: T };
          exceptionDetails?: { text: string };
        }>(
          "Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true, userGesture: true },
          sessionId,
        );
        if (exceptionDetails) throw new Error(exceptionDetails.text);
        return result.value;
      },
      async type(text) {
        // A key's code is its letter's only for these: 46 is Delete, not a dot.
        const code = (letter: string) =>
          /[a-z0-9]/i.test(letter) ? letter.toUpperCase().charCodeAt(0) : 0;
        for (const letter of text) await key(letter, code(letter), letter);
      },
      press: (name) => key(name, KEYS[name].code, KEYS[name].text),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
