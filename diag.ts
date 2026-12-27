import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "diag-"));
const tmux = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "diag", "-f", "/dev/null", ...a]);
const utf8 = Array.from({ length: 700 }, (_, i) => `linha ${i} é ✅`).join("\n");
const hex = (d: Uint8Array) => [...d].map((b) => b.toString(16).padStart(2, "0"));
type How = { way: "hex" | "buffer"; call: number; part: number; pause: number; total?: number };
const hows: How[] = [
  { way: "hex", call: 4000, part: 4000, pause: 0, total: 4000 }, // what 0.7.0 does with one block of the web's
  { way: "hex", call: 4000, part: 4000, pause: 0 },
  { way: "hex", call: 4096, part: 4096, pause: 0 }, // main
  { way: "hex", call: 4096, part: 256, pause: 0 },
  { way: "hex", call: 2048, part: 256, pause: 0 },
  { way: "hex", call: 1024, part: 256, pause: 0 },
  { way: "hex", call: 1000, part: 250, pause: 0 },
  { way: "hex", call: 900, part: 300, pause: 20 },
  { way: "hex", call: 512, part: 512, pause: 0 },
  { way: "hex", call: 512, part: 512, pause: 20 },
  { way: "hex", call: 256, part: 256, pause: 0 },
  { way: "buffer", call: 4096, part: 0, pause: 0 },
  { way: "buffer", call: 1 << 20, part: 0, pause: 0 },
];
const readers = {
  head: (n: number, f: string) => `head -c ${n} > '${f}'`,
  plain: (n: number, f: string) => `perl -e 'open(F,">",$ARGV[0]);select((select(F),$|=1)[0]);my $n=0;while($n<$ARGV[1]){my $r=sysread(STDIN,my $b,4096);last unless $r;print F $b;$n+=$r}' '${f}' ${n}`,
  slow: (n: number, f: string) => `perl -e 'open(F,">",$ARGV[0]);select((select(F),$|=1)[0]);my $n=0;while($n<$ARGV[1]){my $r=sysread(STDIN,my $b,512);last unless $r;print F $b;$n+=$r;select(undef,undef,undef,0.01)}' '${f}' ${n}`,
};
let n = 0;
for (const how of hows)
  for (const [reader, script] of Object.entries(readers)) {
    const data = new TextEncoder().encode(utf8).subarray(0, how.total ?? 1 << 20);
    const s = `s${n++}`;
    const into = join(dir, s);
    tmux("new-session", "-d", "-s", s, "-x", "80", "-y", "24", `stty raw -echo; echo ready; ${script(data.length, into)}; echo done; sleep 60`);
    await Bun.sleep(500);
    const began = performance.now();
    let bad = 0;
    let slowest = 0;
    for (let at = 0; at < data.length; at += how.call) {
      const block = data.subarray(at, at + how.call);
      const one = performance.now();
      let ran: ReturnType<typeof tmux>;
      if (how.way === "hex") {
        const args: string[] = [];
        for (let i = 0; i < block.length; i += how.part)
          args.push(...(i ? [";"] : []), "send-keys", "-t", `=${s}:0.0`, "-H", ...hex(block.subarray(i, i + how.part)));
        ran = tmux(...args);
      } else {
        Bun.spawnSync(["tmux", "-L", "diag", "load-buffer", "-b", "p", "-"], { stdin: block });
        ran = tmux("paste-buffer", "-r", "-d", "-b", "p", "-t", `=${s}:0.0`);
      }
      if (ran.exitCode) bad++;
      slowest = Math.max(slowest, performance.now() - one);
      if (how.pause) await Bun.sleep(how.pause);
    }
    const sent = Math.round(performance.now() - began);
    const sizes: number[] = [];
    for (const ms of [200, 800, 1000, 1000]) {
      await Bun.sleep(ms);
      sizes.push(existsSync(into) ? statSync(into).size : -1);
    }
    const got = existsSync(into) ? readFileSync(into) : Buffer.alloc(0);
    let same = 0;
    while (same < got.length && got[same] === data[same]) same++;
    const done = tmux("capture-pane", "-p", "-t", s).stdout.toString().includes("done");
    console.log(JSON.stringify({ ...how, reader, want: data.length, sizes, same, done, sent, slowest: Math.round(slowest), bad }));
    tmux("kill-session", "-t", s);
  }
tmux("kill-server");
