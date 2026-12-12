import { createPublicKey, randomBytes, verify } from "node:crypto";
import {
  APPROVAL_ARGS_MAX_BYTES,
  APPROVAL_MAX_MS,
  type ApprovalGrant,
  type ApprovalGrantMessage,
  type ApprovalKey,
  approvalGrant,
  approvalKey,
  CONNECTIONS_NAME,
  canonicalJson,
  entityId,
  PROTOCOL_MAJOR,
} from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { DevpitNode } from "./node.ts";

const keyFile = z.object({
  /** The pairing it belongs to: another one starts over. */
  nodeId: entityId,
  keys: z.array(approvalKey).min(1).max(4),
  /** What the cloud names now, when that is not what is trusted. */
  offered: z.array(approvalKey).min(1).max(4).optional(),
});
export type TrustedKeys = z.infer<typeof keyFile>;

const same = (a: ApprovalKey, b: ApprovalKey) => a.id === b.id && a.publicKey === b.publicKey;

/**
 * The keys this node takes approvals from (0600, local): the first the cloud
 * named after pairing, until the operator trusts others here (ADR-0003).
 */
export class ApprovalKeys {
  constructor(private readonly path: string) {}

  /** Throws when the file is there and cannot be read: no key is then trusted. */
  async get(): Promise<TrustedKeys | undefined> {
    const data = await readJson(this.path);
    return data === undefined ? undefined : keyFile.parse(data);
  }

  private async write(next: TrustedKeys): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
  }

  /** Takes note of the keys a welcome names. `refused`: they are not the trusted ones. */
  async offer(nodeId: string, keys: ApprovalKey[]): Promise<"trusted" | "refused"> {
    const now = await this.get();
    if (now?.nodeId !== nodeId) {
      await this.write({ nodeId, keys });
      return "trusted";
    }
    const known = keys.every((k) => now.keys.some((t) => same(k, t)));
    if (known) {
      // One the cloud no longer names is out of use: trusting less needs no word of the operator's.
      const retired = now.keys.some((t) => !keys.some((k) => same(k, t)));
      if (now.offered || retired) await this.write({ nodeId, keys });
      return "trusted";
    }
    if (!Bun.deepEquals(now.offered, keys))
      await this.write({ nodeId, keys: now.keys, offered: keys });
    return "refused";
  }

  /**
   * The operator's word, on this computer, that these public keys are the
   * cloud's. Undefined, and nothing changed, when one is not among those it
   * names now: the operator trusts what they saw, not what came since.
   */
  async trust(publicKeys: string[]): Promise<ApprovalKey[] | undefined> {
    const now = await this.get();
    const offered = now?.offered ?? [];
    if (!now || !publicKeys.length) return undefined;
    if (!publicKeys.every((p) => offered.some((k) => k.publicKey === p))) return undefined;
    const trusted = (k: ApprovalKey) =>
      publicKeys.includes(k.publicKey) || now.keys.some((t) => same(k, t));
    const keys = offered.filter(trusted);
    const rest = keys.length < offered.length;
    await this.write({ nodeId: now.nodeId, keys, ...(rest ? { offered } : {}) });
    return keys;
  }
}

/** Whether `signature` over the grant is that key's. */
function signedBy(key: ApprovalKey, grant: ApprovalGrant, signature: string): boolean {
  try {
    return verify(
      null,
      Buffer.from(canonicalJson(grant), "utf8"),
      createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.publicKey }, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

/** The digest a grant names a call's arguments by. */
export function digestOf(args: Record<string, unknown>): string {
  return new Bun.CryptoHasher("sha256").update(canonicalJson(args)).digest("hex");
}

/** A call that needs an approval; who makes it comes from the process's token. */
export type WantedCall = {
  agentId: string;
  taskId?: string;
  sessionId?: string;
  turnId?: string;
  server: string;
  tool: string;
  args: Record<string, unknown>;
};
export type Permit = { ok: true; grant: ApprovalGrant } | { ok: false; message: string };

const heldFile = z.object({
  held: z.array(
    z.object({
      grant: approvalGrant,
      used: z.number().int().min(0),
      /** The public key that signed it: once that is no longer trusted, neither is this. */
      key: approvalKey.shape.publicKey,
    }),
  ),
  /** Used-up approvals, by id, until they would have expired: none is taken twice. */
  spent: z.record(z.string(), z.number()),
});
type Held = z.infer<typeof heldFile>;

/** How far ahead the cloud's clock may be. */
const SKEW_MS = 5 * 60_000;
const MAX_HELD = 500;
const MAX_SPENT = 10_000;
/** How many different writes one turn or session may have waiting on the operator. */
const MAX_ASKED = 10;

type Answer = { kind: "granted" } | { kind: "asked" | "refused"; message?: string };

/**
 * The signed approvals this node holds (0600, local) and the questions it has
 * open. Every check is made here, on what was signed; a use is on disk before
 * the call it lets through goes out.
 */
export class Approvals {
  readonly keys: ApprovalKeys;
  private readonly log: Logger;
  private loaded: Held | undefined;
  private readonly waiting = new Map<string, (answer: Answer) => void>();
  /** What each turn or session asked for and waits on, by call, until when it counts. */
  private readonly asked = new Map<string, Map<string, number>>();
  /** The trusted keys as last logged: a change is on record however it came. */
  private logged: string | undefined;
  /** One at a time, in the order they came: a grant after the keys that check it. */
  private lane: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      node: DevpitNode;
      nodeId: string;
      path: string;
      keysPath: string;
      logger?: Logger;
      /** How long a call waits for the cloud's answer. */
      waitMs?: number;
    },
  ) {
    this.log = options.logger ?? silentLogger;
    this.keys = new ApprovalKeys(options.keysPath);
    const { node } = options;
    node.onWelcome((welcome) => {
      const keys = welcome.approvalKeys;
      if (keys?.length) void this.next(() => this.noteKeys(keys)).catch(() => {});
    });
    node.on("approval.grant", (m) => this.next(() => this.take(m)));
    node.on("approval.answer", (m) => {
      this.waiting.get(m.requestId)?.({
        kind: m.status,
        ...(m.message ? { message: m.message } : {}),
      });
    });
  }

  private next<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lane.then(work);
    this.lane = run.catch(() => {});
    return run;
  }

  private async noteKeys(keys: ApprovalKey[]): Promise<void> {
    try {
      if ((await this.keys.offer(this.options.nodeId, keys)) === "refused")
        this.log.warn(
          "devpit Agents signs approvals with a key this node does not trust; to see it, run: devpit-node approvals",
          { keys: keys.map((k) => k.id).join(",") },
        );
      await this.trusted();
    } catch (error) {
      this.log.error("could not keep the approval keys", { error: (error as Error).message });
    }
  }

  /** The keys an approval may be signed with now. Throws when their file cannot be read. */
  private async trusted(): Promise<ApprovalKey[]> {
    const kept = await this.keys.get();
    const keys = kept?.nodeId === this.options.nodeId ? kept.keys : [];
    const now = keys.map((k) => `${k.id} ${k.publicKey}`).join(", ") || "none";
    if (now !== this.logged) {
      this.log.info("approval keys trusted", {
        keys: now,
        ...(this.logged ? { before: this.logged } : {}),
      });
      this.logged = now;
    }
    return keys;
  }

  private async read(): Promise<Held> {
    if (!this.loaded) {
      const data = await readJson(this.options.path);
      this.loaded = data === undefined ? { held: [], spent: {} } : heldFile.parse(data);
    }
    const now = Date.now();
    const { held, spent } = this.loaded;
    this.loaded = {
      held: held.filter((h) => Date.parse(h.grant.expiresAt) > now),
      spent: Object.fromEntries(Object.entries(spent).filter(([, until]) => until > now)),
    };
    return this.loaded;
  }

  private async save(next: Held): Promise<void> {
    await writePrivateFile(this.options.path, `${JSON.stringify(next)}\n`);
    this.loaded = next;
  }

  /** Why an approval signed with `key` is not one, or undefined when it is. */
  private faultOf(message: ApprovalGrantMessage, key: ApprovalKey | undefined): string | undefined {
    const { grant, signature } = message;
    if (!key)
      return "its key is not the one this node trusts; if devpit Agents changed it, the operator runs on this computer: devpit-node approvals";
    if (!signedBy(key, grant, signature)) return "its signature does not match";
    if (grant.nodeId !== this.options.nodeId) return "it is for another computer";
    const now = Date.now();
    if (Date.parse(grant.expiresAt) <= now) return "it has expired";
    if (Date.parse(grant.issuedAt) > now + SKEW_MS)
      return "it is from the future: check this computer's clock";
    return undefined;
  }

  private async take(message: ApprovalGrantMessage): Promise<void> {
    const { grant, requestId } = message;
    const answer = requestId ? this.waiting.get(requestId) : undefined;
    const refuse = (why: string) => {
      this.log.warn("refused an approval", { grantId: grant.id, tool: grant.tool, why });
      this.options.node.sendError(
        { code: "approval_invalid", message: `The node refused this approval: ${why}.` },
        message.id,
        grant.id,
      );
      answer?.({ kind: "refused", message: `The approval was refused on this computer: ${why}.` });
    };
    const keys = await this.trusted().catch(() => []);
    const key = keys.find((k) => k.id === message.keyId);
    const fault = this.faultOf(message, key);
    if (fault || !key) return refuse(fault ?? "it has no key");
    const { held, spent } = await this.read();
    if (!Object.hasOwn(spent, grant.id) && !held.some((h) => h.grant.id === grant.id)) {
      if (held.length >= MAX_HELD || Object.keys(spent).length >= MAX_SPENT)
        return refuse("this computer holds too many already");
      await this.save({ held: [...held, { grant, used: 0, key: key.publicKey }], spent });
      this.log.info("approval received", {
        grantId: grant.id,
        agentId: grant.agentId,
        connection: grant.connection,
        tool: grant.tool,
        basis: grant.basis.ref,
        by: grant.basis.by,
        expiresAt: grant.expiresAt,
      });
    }
    answer?.({ kind: "granted" });
  }

  /** Uses an approval held for this very call; on disk before this settles. */
  private async claim(call: WantedCall, digest: string): Promise<ApprovalGrant | undefined> {
    const { held, spent } = await this.read();
    if (!held.length) return undefined;
    const keys = await this.trusted().catch(() => []);
    const fits = held.filter(
      ({ grant, key }) =>
        keys.some((k) => k.publicKey === key) &&
        grant.nodeId === this.options.nodeId &&
        grant.agentId === call.agentId &&
        (grant.server ?? CONNECTIONS_NAME) === call.server &&
        grant.tool === call.tool &&
        (grant.argsDigest ?? digest) === digest &&
        (grant.sessionId ?? call.sessionId) === call.sessionId &&
        (grant.taskId ?? call.taskId) === call.taskId,
    );
    // The one for these arguments before one for any.
    const found = fits.find((h) => h.grant.argsDigest) ?? fits[0];
    if (!found) return undefined;
    const { grant } = found;
    const used = found.used + 1;
    const gone = used >= grant.uses;
    await this.save({
      held: held.flatMap((h) => (h !== found ? [h] : gone ? [] : [{ ...found, used }])),
      spent: gone ? { ...spent, [grant.id]: Date.parse(grant.expiresAt) } : spent,
    });
    this.log.info("approval used", {
      grantId: grant.id,
      agentId: call.agentId,
      ...(call.sessionId ? { sessionId: call.sessionId } : {}),
      ...(call.turnId ? { turnId: call.turnId } : {}),
      connection: grant.connection,
      tool: grant.tool,
      basis: grant.basis.ref,
      by: grant.basis.by,
    });
    return grant;
  }

  /**
   * The writes this call's turn or session has waiting on the operator, with
   * this one; undefined when that is one too many. What an agent reads can
   * steer it, and a flood of questions is how a click is won by tiredness.
   */
  private asks(call: WantedCall, key: string): Map<string, number> | undefined {
    const now = Date.now();
    for (const [who, calls] of this.asked) {
      for (const [each, until] of calls) if (until <= now) calls.delete(each);
      if (!calls.size) this.asked.delete(who);
    }
    const who = call.sessionId ?? call.turnId ?? call.agentId;
    const calls = this.asked.get(who) ?? new Map<string, number>();
    if (!calls.has(key) && calls.size >= MAX_ASKED) return undefined;
    calls.set(key, now + APPROVAL_MAX_MS);
    this.asked.set(who, calls);
    return calls;
  }

  /** Whether this call may go out now; when not, what its agent reads instead of a result. */
  async permit(call: WantedCall): Promise<Permit> {
    const digest = digestOf(call.args);
    const key = `${call.server}:${call.tool}:${digest}`;
    const no = (message: string): Permit => ({ ok: false, message });
    const held = await this.next(() => this.claim(call, digest));
    if (held) {
      this.asked.get(call.sessionId ?? call.turnId ?? call.agentId)?.delete(key);
      return { ok: true, grant: held };
    }
    if (Buffer.byteLength(JSON.stringify(call.args)) > APPROVAL_ARGS_MAX_BYTES)
      return no(
        `${call.tool} did not run: it needs the operator's approval, and its arguments are over ${APPROVAL_ARGS_MAX_BYTES / 1024} KB, too large to show them. Make them smaller.`,
      );
    const { node } = this.options;
    const unsure = no(
      `${call.tool} needs the operator's approval and devpit Agents did not answer, so it did not run. Try again in a moment.`,
    );
    if (!node.connection.online) return unsure;
    const asked = this.asks(call, key);
    if (!asked) {
      this.log.warn("too many writes wait for approval", {
        tool: call.tool,
        agentId: call.agentId,
        ...(call.sessionId ? { sessionId: call.sessionId } : {}),
        ...(call.turnId ? { turnId: call.turnId } : {}),
      });
      return no(
        `${call.tool} did not run and the operator was not asked: ${MAX_ASKED} other calls of yours already wait for their answer. Wait for those first.`,
      );
    }
    let waits = false;
    const requestId = `rq-${randomBytes(12).toString("hex")}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await new Promise<Answer | undefined>((resolve) => {
        this.waiting.set(requestId, resolve);
        timer = setTimeout(() => resolve(undefined), this.options.waitMs ?? 10_000);
        node.send({
          v: PROTOCOL_MAJOR,
          type: "approval.request",
          requestId,
          agentId: call.agentId,
          ...(call.sessionId ? { sessionId: call.sessionId } : { turnId: call.turnId }),
          ...(call.taskId ? { taskId: call.taskId } : {}),
          action: {
            kind: "connection",
            server: call.server,
            tool: call.tool,
            argsDigest: digest,
          },
          args: call.args,
          at: new Date().toISOString(),
        });
      });
      if (!answer) return unsure;
      if (answer.kind === "granted") {
        const given = await this.next(() => this.claim(call, digest));
        return given
          ? { ok: true, grant: given }
          : no(`${call.tool} did not run: the approval that came is not for this call.`);
      }
      if (answer.kind === "refused")
        return no(answer.message ?? `${call.tool} did not run: this agent may not use it.`);
      waits = true;
      return no(
        `${call.tool} writes to an outside service, so it did not run. The operator was asked to approve it, with exactly these arguments, and their answer comes to you here. Go on with what does not depend on it, or end your turn; do not call it again before they answer.${answer.message ? ` ${answer.message}` : ""}`,
      );
    } finally {
      clearTimeout(timer);
      this.waiting.delete(requestId);
      if (!waits) asked.delete(key);
    }
  }
}
