// The maintainer's side of ADR-0012, run by hand on the computer that has the key:
//   bun run specialist key --key FILE              makes the key, once, and prints its public half
//   bun run specialist sign --key FILE IN OUT      signs a package, or with --previous SIGNED a list of
//                                                  withdrawn versions after the one before it
// The private key is read from a file outside any repository, for its owner alone, and is never printed.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonical, privateDir, readWithdrawals, SPECIALIST_KEYS } from "@devpit/node-core";
import { canonicalJson, specialistPackage, specialistWithdrawals } from "@devpit/protocol";

const fail = (why: string): never => {
  console.error(why);
  process.exit(1);
};

/** A key in a checkout is one `git add` away from being published. */
function outsideRepositories(path: string): string {
  const real = canonical(resolve(path));
  for (let dir = dirname(real); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) fail(`Keep the key outside any repository, not in ${dir}.`);
    if (dir === dirname(dir)) return real;
  }
}

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    key: { type: "string" },
    /** The id the node knows the key by. */
    "key-id": { type: "string", default: SPECIALIST_KEYS[0]?.id ?? "specialists-1" },
    /** The signed list before this one: a later one only adds to it. */
    previous: { type: "string" },
  },
});
const [action, from, to] = positionals;
if (!values.key) fail("Name the key's file: --key FILE");
const keyPath = outsideRepositories(values.key as string);

if (action === "key") {
  await privateDir(dirname(keyPath));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  // `wx`: one that is there is never written over.
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
    flag: "wx",
  });
  console.log(publicKey.export({ format: "jwk" }).x);
} else if (action === "sign" && from && to) {
  const info = await lstat(keyPath);
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
    fail(`${keyPath} must be a file of yours that only you can read (chmod 600).`);
  const key = createPrivateKey(await readFile(keyPath, "utf8"));
  const known = SPECIALIST_KEYS.find((k) => k.id === values["key-id"]);
  const { x } = createPublicKey(key).export({ format: "jwk" });
  if (known && known.publicKey !== x)
    fail(`This is not the key nodes know as ${known.id}: a new key has an id of its own.`);
  const data = JSON.parse(await readFile(from, "utf8"));
  const isList = data.kind === "specialist.withdrawals";
  const what = (isList ? specialistWithdrawals : specialistPackage).parse(data);
  if (what.kind === "specialist.withdrawals" && what.number > 0) {
    if (!values.previous) fail("Name the signed list before this one: --previous FILE");
    const mine = { id: values["key-id"], publicKey: String(x) };
    const before = readWithdrawals(
      [...SPECIALIST_KEYS.filter((k) => k.id !== mine.id), mine],
      JSON.parse(await readFile(values.previous as string, "utf8")),
    ).withdrawals;
    if (what.number <= before.number) fail(`Its number must be above ${before.number}.`);
    const has = new Set(what.versions.map((v) => `${v.id} ${v.version}`));
    for (const v of before.versions)
      if (!has.has(`${v.id} ${v.version}`)) fail(`It leaves out ${v.id} ${v.version}.`);
  }
  const signed = {
    [isList ? "withdrawals" : "package"]: what,
    keyId: values["key-id"],
    signature: sign(null, Buffer.from(canonicalJson(what)), key).toString("base64url"),
  };
  // `wx`: nothing is written over, the key least of all.
  await writeFile(to, `${JSON.stringify(signed, null, 2)}\n`, { flag: "wx" });
  console.log(to);
} else fail("Usage: specialist key --key FILE | specialist sign --key FILE IN OUT");
