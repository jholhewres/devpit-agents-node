import { join } from "node:path";
import type {
  AgentScope,
  SignedSpecialistGrant,
  SpecialistInstall,
  SpecialistPackage,
  SpecialistRunGrant,
} from "@devpit/protocol";
import { type AllowList, tryCanonical, within } from "../allowlist.ts";
import type { Approvals } from "../approvals.ts";
import { inScope, outsideScope } from "../scope.ts";
import { above, type PermissionPolicy } from "../sessions/permissions.ts";
import { SpecialistRefused } from "./signed.ts";
import type { SpecialistStore } from "./store.ts";

const NOT_APPROVED = () =>
  new SpecialistRefused(
    "approval_invalid",
    "It has no unused approval of yours for exactly this on this computer.",
  );

/**
 * Whether a Specialist may be installed or run here: what it is, by devpit's
 * signature; where and how far, by this computer's own settings; and that the
 * operator clicked for exactly this. The click is used up last.
 */
export class SpecialistAdmission {
  constructor(
    private readonly options: {
      store: SpecialistStore;
      approvals: Pick<Approvals, "claimSpecialist">;
      allowList: Pick<AllowList, "check">;
      permissions: Pick<PermissionPolicy, "get">;
    },
  ) {}

  /** The package an order may install; it is not kept yet. */
  async install(order: SpecialistInstall): Promise<SpecialistPackage> {
    const { store, approvals } = this.options;
    const { grant } = order.approval;
    await store.withdraw(order.withdrawals);
    const { signed, digest } = await store.check(order.package);
    const pkg = signed.package;
    if (
      grant.kind !== "specialist.install" ||
      grant.specialist !== pkg.id ||
      grant.version !== pkg.version ||
      grant.digest !== digest ||
      !(await approvals.claimSpecialist(order.approval))
    )
      throw NOT_APPROVED();
    // Withdrawn while the click was used.
    await store.check(order.package);
    return pkg;
  }

  /** Where and how far a version may go here now; throws when it may not. */
  async place(
    asked: { specialist: string; version: string; folder: string; paths?: string[] },
    scope: AgentScope,
  ): Promise<{ pkg: SpecialistPackage; folder: string }> {
    const { store, allowList, permissions } = this.options;
    const pkg = await store.get(asked.specialist, asked.version);
    const { ceiling } = await permissions.get();
    if (above(pkg.limits.level, ceiling))
      throw new SpecialistRefused(
        "permission_mode_refused",
        `It needs the level "${pkg.limits.level}" and this computer allows up to "${ceiling}".`,
      );
    const folder = allowList.check(asked.folder);
    if (!folder.ok) throw new SpecialistRefused("folder_not_allowed", folder.reason);
    for (const path of ["", ...(asked.paths ?? [])]) {
      const real = tryCanonical(join(folder.path, path));
      if (!real || !within(real, folder.path))
        throw new SpecialistRefused("folder_not_allowed", "A chosen path leads out of the folder.");
      // Only what was said: no scope is none here, not any folder.
      if (!scope || !inScope(scope, real)) {
        const { code, reason } = outsideScope(asked.folder);
        throw new SpecialistRefused(code, reason);
      }
    }
    return { pkg, folder: folder.path };
  }

  /** What a click lets run, and the folder as it really is. */
  /** Uses the click of a run that was cancelled before it began, so the same order does not run later. */
  async drop(approval: SignedSpecialistGrant): Promise<void> {
    await this.options.approvals.claimSpecialist(approval);
  }

  async run(
    approval: SignedSpecialistGrant,
    scope: AgentScope,
  ): Promise<{ pkg: SpecialistPackage; grant: SpecialistRunGrant; folder: string }> {
    const { grant } = approval;
    if (grant.kind !== "specialist.run") throw NOT_APPROVED();
    // A whole new attack is not what the operator clicked for.
    if (grant.repeat !== undefined)
      throw new SpecialistRefused(
        "repeat_unsupported",
        "This node cannot repeat an attack yet, so nothing ran. Start a new one.",
      );
    await this.place(grant, scope);
    if (!(await this.options.approvals.claimSpecialist(approval))) throw NOT_APPROVED();
    // Again: a version withdrawn or a folder closed while the click was used.
    return { ...(await this.place(grant, scope)), grant };
  }
}
