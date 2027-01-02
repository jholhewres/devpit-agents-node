import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReachOptions } from "../src/web/call.ts";

export type Seen = { method: string; path: string; headers: Headers; body: string };

/** A service over https under any name, with a certificate made for the test. */
export async function fakeService(
  names: string[],
  answer: (seen: Seen) => Response | Promise<Response>,
): Promise<{ port: number; seen: Seen[]; reach: ReachOptions; stop: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "devpit-service-"));
  const [key, cert] = [join(dir, "key"), join(dir, "cert")];
  const made = Bun.spawnSync([
    ...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
    ...["-keyout", key, "-out", cert, "-subj", `/CN=${names[0]}`],
    ...["-addext", `subjectAltName=${names.map((name) => `DNS:${name}`).join(",")}`],
  ]);
  if (made.exitCode !== 0) throw new Error("openssl could not make a certificate");
  const ca = await Bun.file(cert).text();
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { key: Bun.file(key), cert: ca },
    async fetch(req) {
      const url = new URL(req.url);
      const one = {
        method: req.method,
        path: url.pathname + url.search,
        headers: req.headers,
        body: await req.text(),
      };
      seen.push(one);
      return answer(one);
    },
  });
  return {
    port: server.port ?? 0,
    seen,
    reach: { ca, lookup: async () => [{ address: "127.0.0.1" }], mayReach: () => true },
    stop: async () => {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
