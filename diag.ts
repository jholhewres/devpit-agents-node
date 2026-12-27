import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "diag-"));
const tmux = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "diag", "-f", "/dev/null", ...a]);
const texts = {
  utf8: Array.from({ length: 700 }, (_, i) => `linha ${i} é ✅`).join("\n"),
  ascii: Array.from({ length: 700 }, (_, i) => `linha ${i} e ok.`).join("\n"),
};
let n = 0;
const how = {
  hex: (s: string, part: Uint8Array) => tmux("send-keys", "-t", s, "-H", ...[...part].map((b) => b.toString(16).padStart(2, "0"))),
  buffer: (s: string, part: Uint8Array) => {
    Bun.spawnSync(["tmux", "-L", "diag", "load-buffer", "-b", "p", "-"], { stdin: part });
    return tmux("paste-buffer", "-r", "-d", "-b", "p", "-t", s);
  },
};
for (const [kind, text] of Object.entries(texts))
  for (const [way, send] of Object.entries(how))
    for (const [chunk, pause] of [[4096, 0], [4096, 100], [1000, 0], [500, 20]] as const)
      for (const reader of ["head", "cat"]) {
        const data = new TextEncoder().encode(text);
        const s = `s${n++}`;
        const into = join(dir, s);
        const read = reader === "head" ? `head -c ${data.length} > '${into}'` : `cat > '${into}'`;
        tmux("new-session", "-d", "-s", s, "-x", "80", "-y", "24", `stty raw -echo; echo ready; ${read}; echo done; sleep 60`);
        await Bun.sleep(500);
        const began = Date.now();
        const codes: (number | null)[] = [];
        for (let at = 0; at < data.length; at += chunk) {
          codes.push(send(s, data.subarray(at, at + chunk)).exitCode);
          if (pause) await Bun.sleep(pause);
        }
        const sent = Date.now() - began;
        await Bun.sleep(2500);
        const got = existsSync(into) ? readFileSync(into) : Buffer.alloc(0);
        let same = 0;
        while (same < got.length && got[same] === data[same]) same++;
        const shown = tmux("capture-pane", "-p", "-t", s).stdout.toString().includes("done");
        console.log(JSON.stringify({ kind, way, chunk, pause, reader, want: data.length, got: got.length, same, done: shown, sent, bad: codes.filter(Boolean).length }));
        tmux("kill-session", "-t", s);
      }
tmux("kill-server");
