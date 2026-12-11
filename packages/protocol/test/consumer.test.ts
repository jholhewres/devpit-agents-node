import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@devpit/protocol";

const pkgDir = new URL("..", import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), "devpit-protocol-consumer-"));

afterAll(() => rm(dir, { recursive: true, force: true }));

test("another checkout imports @devpit/protocol by name through a file: dependency", async () => {
  await Bun.write(
    join(dir, "package.json"),
    JSON.stringify({
      name: "consumer",
      private: true,
      type: "module",
      dependencies: { "@devpit/protocol": `file:${pkgDir}`, zod: "4.6.7" },
    }),
  );
  await Bun.write(
    join(dir, "main.ts"),
    `import { decodeCloudToNode, PROTOCOL_VERSION } from "@devpit/protocol";
const r = decodeCloudToNode('{"v":1,"type":"ping","id":"p1"}');
console.log(PROTOCOL_VERSION, r.ok && r.message.type);`,
  );
  const install = Bun.spawnSync(["bun", "install"], { cwd: dir, stderr: "pipe" });
  expect(install.exitCode).toBe(0);
  const run = Bun.spawnSync(["bun", "main.ts"], { cwd: dir });
  expect(run.stdout.toString().trim()).toBe(`${PROTOCOL_VERSION} ping`);
}, 60_000);
