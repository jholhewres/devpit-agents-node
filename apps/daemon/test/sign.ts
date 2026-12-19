import { join } from "node:path";

/** A key of the test's own, made with the tool releases are signed with; answers its public half. */
export async function newKey(dir: string, name = "key"): Promise<{ file: string; key: string }> {
  const file = join(dir, name);
  run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", file]);
  const [type, blob] = (await Bun.file(`${file}.pub`).text()).split(" ");
  return { file, key: `${type} ${blob}` };
}

/** The signature of `text`, as a release's workflow makes it. */
export const sign = (file: string, purpose: string, text: string): string =>
  run(["ssh-keygen", "-Y", "sign", "-q", "-f", file, "-n", purpose], text);

function run(cmd: string[], input = ""): string {
  const proc = Bun.spawnSync(cmd, { stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${proc.stderr}`);
  return proc.stdout.toString();
}
