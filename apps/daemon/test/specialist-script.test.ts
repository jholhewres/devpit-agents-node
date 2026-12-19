import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SpecialistStore } from "@devpit/node-core";
import { tempHome } from "../../../packages/core/test/helpers.ts";
import { pentest } from "../../../packages/core/test/specialist-kit.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
const script = new URL("../scripts/specialist.ts", import.meta.url).pathname;
const run = (action: string, ...args: string[]) => {
  const id = args.includes("--key-id") ? [] : ["--key-id", "test-1"];
  const cmd = [process.execPath, script, action, ...id, ...args];
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd);
  return { code: exitCode, out: stdout.toString().trim(), err: stderr.toString() };
};

beforeEach(async () => {
  home = await tempHome("dpn-sign-");
});
afterEach(() => home.cleanup());

test("makes a key only its owner reads, and what it signs a node with its public half takes", async () => {
  const key = join(home.home, "keys", "signing.pem");
  const made = run("key", "--key", key);
  expect(made.code).toBe(0);
  expect((await stat(key)).mode & 0o777).toBe(0o600);
  const secret = (await Bun.file(key).text()).split("\n")[1] as string;

  const [pkg, list] = [join(home.home, "pkg.json"), join(home.home, "list.json")];
  await writeFile(pkg, JSON.stringify(pentest({ withdrawals: 0 })));
  await writeFile(
    list,
    JSON.stringify({
      kind: "specialist.withdrawals",
      number: 0,
      versions: [],
      issuedAt: "2026-12-19T12:00:00.000Z",
    }),
  );
  const signed = [pkg, list].map((from) => run("sign", "--key", key, from, `${from}.signed`));
  expect(signed.map((s) => s.code)).toEqual([0, 0]);
  const store = new SpecialistStore(join(home.home, "node"), [
    { id: "test-1", publicKey: made.out },
  ]);
  await store.withdraw(await Bun.file(`${list}.signed`).json());
  expect((await store.add(await Bun.file(`${pkg}.signed`).json())).id).toBe("pentest");

  // The private half is in nothing it wrote or said.
  const said = [made, ...signed].map((s) => s.out + s.err).join("\n");
  const wrote =
    (await Bun.file(`${pkg}.signed`).text()) + (await Bun.file(`${list}.signed`).text());
  expect(said + wrote).not.toContain(secret);

  // One that is there is not written over, and one others can read is not used.
  expect(run("key", "--key", key).code).not.toBe(0);
  await chmod(key, 0o644);
  expect(run("sign", "--key", key, pkg, `${pkg}.2`).code).toBe(1);
  await chmod(key, 0o600);

  // It writes over nothing, the key least of all, and a later list only adds to the one before.
  expect(run("sign", "--key", key, pkg, key).code).not.toBe(0);
  expect((await Bun.file(key).text()).split("\n")[1]).toBe(secret);
  const gone = [{ id: "pentest", version: "1.0.0" }];
  const later = async (number: number, versions: object[], previous: string) => {
    const file = join(home.home, `list-${number}-${versions.length}.json`);
    const issuedAt = "2026-12-19T12:00:00.000Z";
    await writeFile(
      file,
      JSON.stringify({ kind: "specialist.withdrawals", number, versions, issuedAt }),
    );
    return run("sign", "--key", key, "--previous", previous, file, `${file}.signed`).code;
  };
  expect(await later(1, gone, `${list}.signed`)).toBe(0);
  expect(await later(2, [], join(home.home, "list-1-1.json.signed"))).toBe(1);
  expect(await later(1, [...gone, ...gone], join(home.home, "list-1-1.json.signed"))).toBe(1);
  // Only after a list devpit signed, and never under the id of a key that is another.
  const forged = { ...(await Bun.file(`${list}.signed`).json()), signature: "A".repeat(86) };
  await writeFile(join(home.home, "forged"), JSON.stringify(forged));
  expect(await later(3, gone, join(home.home, "forged"))).toBe(1);
  expect(run("sign", "--key", key, "--key-id", "specialists-1", pkg, `${pkg}.3`).code).toBe(1);
  // Several programs started one after another, on a busy computer.
}, 60_000);

test("keeps no key inside a repository", async () => {
  await mkdir(join(home.home, "repo", ".git"), { recursive: true });
  const key = join(home.home, "repo", "deep", "signing.pem");
  expect(run("key", "--key", key)).toMatchObject({ code: 1 });
  expect(await Bun.file(key).exists()).toBe(false);
});
