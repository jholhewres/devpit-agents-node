import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type NanobotOperation, type NanobotStart, nanobotOperation } from "@devpit/protocol";
import type { Approvals } from "./approvals.ts";
import { canonical } from "./canonical.ts";
import { ownEntry } from "./files.ts";
import type { NodePaths } from "./paths.ts";
import { RunRefused } from "./run-tools.ts";
import { PermissionPolicy } from "./sessions/permissions.ts";
import type { Work } from "./supervisor.ts";

const MAX_BYTES = 1024 * 1024;
const MAX_OPERATIONS = 64;

/** Private and executable by this account alone, without any special mode bits. */
function ours(info: Stats): boolean {
  const mode = info.mode & 0o7777;
  return info.uid === process.getuid?.() && (mode === 0o700 || mode === 0o500);
}

async function directory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  return !!info?.isDirectory() && ours(info);
}

function eligible(info: Stats): boolean {
  return info.isFile() && ours(info) && info.nlink === 1 && info.size > 0 && info.size <= MAX_BYTES;
}

/** Check and read one open file. Never follow a link or wait for a FIFO. */
async function executable(path: string): Promise<Buffer | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!eligible(info)) return;
    // Bound the read even if a replacement is being written at the same time.
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes);
    return bytesRead === info.size ? bytes.subarray(0, bytesRead) : undefined;
  } finally {
    await file.close();
  }
}

/** Only names enumerated locally become paths. No order supplies any part of a command. */
export class NanobotOperations {
  constructor(
    private readonly paths: NodePaths,
    private readonly approvals: Approvals,
  ) {}

  private async *entries(wanted?: NanobotOperation) {
    const { home } = this.paths;
    const root = join(home, "nanobot-operations");
    if (!(await directory(home)) || !(await directory(root))) return;
    await ownEntry(home);
    let count = 0;
    for (const action of (await readdir(root)).sort()) {
      if (!nanobotOperation.shape.action.safeParse(action).success) continue;
      const folder = join(root, action);
      if (!(await directory(folder))) continue;
      for (const target of (await readdir(folder)).sort()) {
        if (!nanobotOperation.shape.target.safeParse(target).success) continue;
        const path = join(folder, target);
        const info = await lstat(path).catch(() => undefined);
        if (!info || !eligible(info)) continue;
        if (++count > MAX_OPERATIONS) return;
        if (wanted && (action !== wanted.action || target !== wanted.target)) continue;
        const bytes = await executable(path).catch(() => undefined);
        if (!bytes) continue;
        const revision = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
        yield { operation: { action, target, revision }, bytes };
      }
    }
  }

  async list(): Promise<NanobotOperation[]> {
    const operations: NanobotOperation[] = [];
    try {
      for await (const { operation } of this.entries()) operations.push(operation);
      return operations;
    } catch {
      return [];
    }
  }

  async run(
    signed: NonNullable<NanobotStart["operation"]>,
    work: Work,
    dir: string,
    stopped: () => boolean,
  ): Promise<boolean> {
    const { grant } = signed;
    if (!(await this.approvals.claimOperation(signed)))
      throw new RunRefused("approval_invalid", "The operation has no valid unused approval.");
    for await (const { operation, bytes } of this.entries(grant)) {
      if (operation.revision !== grant.revision) break;
      // Run the bytes just hashed, not a path the operator may replace after the check.
      await ownEntry(dir);
      if (canonical(dir) !== join(canonical(this.paths.home), "run", "nanobots", basename(dir)))
        break;
      const copy = join(dir, "operation");
      await writeFile(copy, bytes, { mode: 0o500, flag: "wx" });
      if ((await new PermissionPolicy(this.paths.permissions).get()).ceiling !== "full")
        throw new RunRefused(
          "permission_mode_refused",
          "Operations require the full node ceiling.",
        );
      if (stopped() || Date.now() >= Date.parse(grant.expiresAt)) break;
      return work.runOperation(copy, dir);
    }
    throw new RunRefused("operation_refused", "The approved operation is not available.");
  }
}
