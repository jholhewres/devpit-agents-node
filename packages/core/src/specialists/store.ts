import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type ApprovalKey,
  approvalKeyId,
  type SignedSpecialistPackage,
  type SignedSpecialistWithdrawals,
  type SpecialistPackage,
  specialistId,
  specialistVersion,
} from "@devpit/protocol";
import { alone } from "../alone.ts";
import { digestOf } from "../approvals.ts";
import { readJson, writePrivateFile } from "../files.ts";
import { readPackage, readWithdrawals, SPECIALIST_KEYS, SpecialistRefused } from "./signed.ts";

type Withdrawals = SignedSpecialistWithdrawals["withdrawals"];

/** Versions kept of each Specialist: the one in use and those to go back to. */
const KEPT = 3;

const newestFirst = (a: string, b: string): number => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) {
    const d = (y?.[i] ?? 0) - (x?.[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/** Undefined for a file signed with a key this node no longer has: it counts for nothing. */
const unlessDropped = (error: unknown): undefined => {
  if (error instanceof SpecialistRefused && error.code === "specialist_unknown_key")
    return undefined;
  throw error;
};

/** Undefined for a file that holds nothing signed; one that only cannot be read may. */
const unlessSpoiled = (error: unknown): undefined => {
  if (error instanceof SyntaxError || error instanceof SpecialistRefused) return undefined;
  throw error;
};

const BEFORE = "withdrawals.json";

/**
 * The Specialists installed on this computer, each as devpit signed it, and the
 * newest list of withdrawn versions seen of each key. Both are checked again at every read.
 */
export class SpecialistStore {
  private readonly packages: string;

  constructor(
    private readonly dir: string,
    /** Others only in tests. */
    private readonly keys: readonly ApprovalKey[] = SPECIALIST_KEYS,
    /** The one key of the releases that kept a single list. */
    private readonly oldKey = "specialists-1",
  ) {
    this.packages = join(dir, "packages");
  }

  /** Each key's list is apart: a release that lacks a key writes over nothing of it. */
  private listOf(keyId: string): string {
    return join(this.dir, `withdrawals-${approvalKeyId.parse(keyId)}.json`);
  }

  /** The one list that releases up to 0.3.16 kept; undefined when it is another key's. */
  private async before(keyId: string): Promise<Withdrawals | undefined> {
    const data = await readJson(join(this.dir, BEFORE));
    if (data === undefined) return undefined;
    const signed = await Promise.resolve()
      .then(() => readWithdrawals(this.keys, data))
      .catch(unlessDropped);
    return signed?.keyId === keyId ? signed.withdrawals : undefined;
  }

  private async listBy(keyId: string): Promise<Withdrawals | undefined> {
    const data = await readJson(this.listOf(keyId));
    if (data === undefined) return this.before(keyId);
    const signed = readWithdrawals(this.keys, data);
    if (signed.keyId !== keyId)
      throw new SpecialistRefused("specialist_invalid", "The list is another key's.");
    return signed.withdrawals;
  }

  /**
   * What the lists of the keys this node has say together; undefined before the
   * first. Throws when a file is not as devpit signed it.
   */
  private async held(): Promise<Pick<Withdrawals, "number" | "versions"> | undefined> {
    const all = await Promise.all(this.keys.map((key) => this.listBy(key.id)));
    const lists = all.filter((list) => list !== undefined);
    if (!lists.length) return undefined;
    return {
      number: Math.max(...lists.map((list) => list.number)),
      versions: lists.flatMap((list) => list.versions),
    };
  }

  /** Keeps a newer list and drops what it withdraws. False when its key's is this one or newer. */
  async withdraw(data: unknown): Promise<boolean> {
    const signed = readWithdrawals(this.keys, data);
    const path = this.listOf(signed.keyId);
    return alone(path, async () => {
      // A spoiled one holds nothing up: this one mends it. One that only cannot be read may be newer.
      const now = await this.listBy(signed.keyId).catch(unlessSpoiled);
      if (now && now.number >= signed.withdrawals.number) return false;
      await writePrivateFile(path, `${JSON.stringify(signed)}\n`);
      // A node that goes back to one of those releases reads only this.
      if (signed.keyId === this.oldKey)
        await writePrivateFile(join(this.dir, BEFORE), `${JSON.stringify(signed)}\n`);
      // A spoiled one of an older release says nothing, and would stop another key's.
      await this.before(signed.keyId).catch(async (error) => {
        unlessSpoiled(error);
        await rm(join(this.dir, BEFORE), { force: true });
      });
      for (const { id, version } of signed.withdrawals.versions)
        await rm(this.pathOf(id, version), { force: true });
      return true;
    });
  }

  private pathOf(id: string, version: string): string {
    // Both become a path: nothing that did not pass its pattern does.
    return join(this.packages, specialistId.parse(id), `${specialistVersion.parse(version)}.json`);
  }

  /** Refuses a withdrawn version, and one signed knowing of a list this node has not seen. */
  private async standing(pkg: SpecialistPackage): Promise<void> {
    const list = await this.held();
    if (!list || list.number < pkg.withdrawals)
      throw new SpecialistRefused(
        "specialist_list_missing",
        "This node has not received the list of withdrawn versions this one needs.",
      );
    if (list.versions.some((v) => v.id === pkg.id && v.version === pkg.version))
      throw new SpecialistRefused(
        "specialist_withdrawn",
        `Version ${pkg.version} was withdrawn by devpit and does not run.`,
      );
  }

  /** The package, once it is devpit's and not withdrawn; nothing is kept. */
  async check(data: unknown): Promise<{ signed: SignedSpecialistPackage; digest: string }> {
    const signed = readPackage(this.keys, data);
    await this.standing(signed.package);
    const digest = digestOf(signed.package);
    const there = await this.file(signed.package.id, signed.package.version).catch(unlessDropped);
    if (there && digestOf(there) !== digest)
      throw new SpecialistRefused(
        "specialist_changed",
        "Another package with this same version is installed: a version never changes.",
      );
    return { signed, digest };
  }

  /** What is on disk for a version, as devpit signed it. */
  private async file(id: string, version: string): Promise<SpecialistPackage | undefined> {
    const data = await readJson(this.pathOf(id, version));
    return data === undefined ? undefined : readPackage(this.keys, data).package;
  }

  /** Keeps a package for use, and only the newest few beside it. */
  async add(data: unknown): Promise<SpecialistPackage> {
    const { signed } = await this.check(data);
    const { id, version } = signed.package;
    await writePrivateFile(this.pathOf(id, version), `${JSON.stringify(signed)}\n`);
    const others = (await this.versions(id)).filter((v) => v !== version);
    let kept = 1;
    for (const old of others) {
      // One that cannot run takes no place from one to go back to.
      const usable = await this.get(id, old).catch(() => undefined);
      if (!usable || ++kept > KEPT) await rm(this.pathOf(id, old), { force: true });
    }
    return signed.package;
  }

  private async versions(id: string): Promise<string[]> {
    const files = await readdir(join(this.packages, id)).catch(() => []);
    return files
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -".json".length))
      .filter((v) => specialistVersion.safeParse(v).success)
      .sort(newestFirst);
  }

  /** An installed version, checked again as it is on disk now. */
  async get(id: string, version: string): Promise<SpecialistPackage> {
    const pkg = await this.file(id, version);
    if (!pkg) {
      const list = await this.held();
      if (list?.versions.some((v) => v.id === id && v.version === version))
        throw new SpecialistRefused(
          "specialist_withdrawn",
          `Version ${version} was withdrawn by devpit and does not run.`,
        );
      throw new SpecialistRefused(
        "specialist_missing",
        `Version ${version} is not installed on this computer.`,
      );
    }
    if (pkg.id !== id || pkg.version !== version)
      throw new SpecialistRefused("specialist_invalid", "The file is another Specialist's.");
    await this.standing(pkg);
    return pkg;
  }

  /** What may run here now, newest first; what does not pass its checks is left out. */
  async list(): Promise<SpecialistPackage[]> {
    const found: SpecialistPackage[] = [];
    const ids = await readdir(this.packages).catch(() => []);
    for (const id of ids.filter((i) => specialistId.safeParse(i).success).sort())
      for (const version of await this.versions(id)) {
        const pkg = await this.get(id, version).catch(() => undefined);
        if (pkg) found.push(pkg);
      }
    return found;
  }
}
