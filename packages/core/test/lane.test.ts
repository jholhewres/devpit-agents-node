import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Asker, type ExecResult, Lane, Tmux } from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

const answer = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const silence: ExecResult = { code: -1, stdout: "", stderr: "", timedOut: true };

describe("asking a program one thing at a time", () => {
  function lane() {
    let now = 0;
    const told: boolean[] = [];
    const asked: string[] = [];
    const answers = new Map<string, (result: ExecResult) => void>();
    const made = new Lane(
      (silent) => told.push(silent),
      () => now,
    );
    const ask = (what: string, asker: Asker = "node") =>
      made.ask(asker, () => {
        asked.push(what);
        return new Promise((resolve) => answers.set(what, resolve));
      });
    const says = async (what: string, result = answer(what)) => {
      answers.get(what)?.(result);
      await Bun.sleep(1);
    };
    return { made, told, asked, ask, says, pass: (ms: number) => (now += ms) };
  }

  test("the most pressing goes first, and in order among the same", async () => {
    const { asked, ask, says } = lane();
    const first = ask("read 1", "cloud");
    for (const [what, asker] of [
      ["read 2", "cloud"],
      ["sweep", "node"],
      ["type 1", "type"],
      ["type 2", "type"],
      ["end", "end"],
    ] as const)
      void ask(what, asker);
    expect(asked).toEqual(["read 1"]);
    const order = ["read 1", "end", "type 1", "type 2", "sweep", "read 2"];
    for (const what of order) await says(what);
    expect(asked).toEqual(order);
    expect((await first).stdout).toBe("read 1");
  });

  test("after one with no answer the rest fail at once, until a later one is answered", async () => {
    const { made, told, asked, ask, says, pass } = lane();
    const all = [ask("a"), ask("b"), ask("c", "end")];
    await says("a", silence);
    expect((await Promise.all(all)).map((r) => r.timedOut)).toEqual([true, true, true]);
    expect((await ask("d", "end")).timedOut).toBe(true);
    expect(asked).toEqual(["a"]);
    expect(made.silent).toBe(true);
    pass(5000);
    // One alone finds out; what comes meanwhile does not wait for it.
    const tried = ask("e");
    expect((await ask("f")).timedOut).toBe(true);
    await says("e", silence);
    expect((await tried).timedOut).toBe(true);
    expect((await ask("g")).timedOut).toBe(true);
    pass(5000);
    const again = ask("h");
    await says("h");
    expect((await again).stdout).toBe("h");
    expect(made.silent).toBe(false);
    void ask("i");
    expect(asked).toEqual(["a", "e", "h", "i"]);
    expect(told).toEqual([true, false]);
  });

  test("a key tmux did not take is told, and one that cannot start is no answer", async () => {
    const home = await tempHome("dpn-lane-");
    const says = (run: () => Promise<ExecResult>) =>
      new Tmux("devpit-test", join(home.home, "tmux.conf"), "tmux", run);
    const failing = says(async () => ({ ...answer(""), code: 1 }));
    expect(failing.keys("dp-s1", "Enter")).rejects.toThrow("send-keys");
    expect(failing.silent).toBe(false);
    const gone = says(() => Promise.reject(new Error("no process left")));
    expect(await gone.panes()).toBeUndefined();
    expect(gone.silent).toBe(true);
    expect(await gone.kill("dp-s1")).toBe(false);
    await home.cleanup();
  });
});
