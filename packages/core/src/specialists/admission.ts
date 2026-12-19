import type {
  AgentScope,
  SignedSpecialistGrant,
  SpecialistInstall,
  SpecialistPackage,
  SpecialistRunGrant,
} from "@devpit/protocol";
import type { AllowList } from "../allowlist.ts";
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
    return pkg;
  }

  /** What a click lets run, and the folder as it really is. */
  async run(
    approval: SignedSpecialistGrant,
    scope: AgentScope | undefined,
  ): Promise<{ pkg: SpecialistPackage; grant: SpecialistRunGrant; folder: string }> {
    const { store, approvals, allowList, permissions } = this.options;
    const { grant } = approval;
    if (grant.kind !== "specialist.run") throw NOT_APPROVED();
    const pkg = await store.get(grant.specialist, grant.version);
    const { ceiling } = await permissions.get();
    if (above(pkg.limits.level, ceiling))
      throw new SpecialistRefused(
        "permission_mode_refused",
        `It needs the level "${pkg.limits.level}" and this computer allows up to "${ceiling}".`,
      );
    const folder = allowList.check(grant.folder);
    if (!folder.ok) throw new SpecialistRefused("folder_not_allowed", folder.reason);
    if (!inScope(scope, folder.path)) {
      const { code, reason } = outsideScope(grant.folder);
      throw new SpecialistRefused(code, reason);
    }
    if (!(await approvals.claimSpecialist(approval))) throw NOT_APPROVED();
    return { pkg, grant, folder: folder.path };
  }
}
