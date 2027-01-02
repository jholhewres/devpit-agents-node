import { createPublicKey, randomBytes, verify } from "node:crypto";
import {
  ACTIONS_LOCAL,
  APPROVAL_ARGS_MAX_BYTES,
  APPROVAL_MAX_MS,
  type ApprovalGrant,
  type ApprovalGrantMessage,
  type ApprovalKey,
  approvalGrant,
  approvalGrantMessage,
  approvalKey,
  CLI_CONNECTORS,
  CONNECTIONS_NAME,
  canonicalJson,
  entityId,
  MISSION_TOOLS_GRANT_MS,
  type NanobotStart,
  PROTOCOL_MAJOR,
  type SignedMissionTools,
  type SignedSpecialistGrant,
  SPECIALIST_GRANT_MS,
} from "@devpit/protocol";
import { z } from "zod";
import { alone } from "./alone.ts";
import { readJson, writePrivateFile } from "./files.ts";
import type { HiddenValues } from "./hide-values.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { DevpitNode } from "./node.ts";

const keyFile = z.object({
  /** The pairing it belongs to: another one starts over. */
  nodeId: entityId,
  /** None once the cloud names others only: the operator's word is then needed. */
  keys: z.array(approvalKey).max(4),
  /** What the cloud names now, when that is not what is trusted. */
  offered: z.array(approvalKey).min(1).max(4).optional(),
  /** When `keys` last changed and what they were, for the log. */
  changed: z.object({ at: z.string(), before: z.array(approvalKey) }).optional(),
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

  /** Keeps `next`, and what was trusted before when that changes. */
  private async write(now: TrustedKeys | undefined, next: TrustedKeys): Promise<void> {
    const before = now?.nodeId === next.nodeId ? now.keys : [];
    const changed = Bun.deepEquals(before, next.keys)
      ? now?.changed
      : { at: new Date().toISOString(), before };
    const file: TrustedKeys = { ...next, ...(changed ? { changed } : {}) };
    await writePrivateFile(this.path, `${JSON.stringify(file, null, 2)}\n`);
  }

  /** Takes note of the keys a welcome names. `refused`: they are not the trusted ones. */
  offer(nodeId: string, keys: ApprovalKey[]): Promise<"trusted" | "refused"> {
    // The node notes keys while the operator's command trusts one: neither undoes the other.
    return alone(this.path, () => this.offerNow(nodeId, keys));
  }

  private async offerNow(nodeId: string, keys: ApprovalKey[]): Promise<"trusted" | "refused"> {
    const now = await this.get();
    if (now?.nodeId !== nodeId) {
      // Naming none is no first word: the first key named is still the one trusted.
      if (!keys.length) return "trusted";
      await this.write(now, { nodeId, keys });
      return "trusted";
    }
    // One the cloud no longer names is out: trusting less needs no word of the operator's.
    const kept = now.keys.filter((t) => keys.some((k) => same(k, t)));
    const known = keys.every((k) => kept.some((t) => same(k, t)));
    const offered = known ? undefined : keys;
    if (kept.length < now.keys.length || !Bun.deepEquals(now.offered, offered))
      await this.write(now, { nodeId, keys: kept, ...(offered ? { offered } : {}) });
    return known ? "trusted" : "refused";
  }

  /**
   * The operator's word, on this computer, that these public keys are the
   * cloud's. Undefined, and nothing changed, when one is not among those it
   * names now: the operator trusts what they saw, not what came since.
   */
  trust(publicKeys: string[]): Promise<ApprovalKey[] | undefined> {
    return alone(this.path, () => this.trustNow(publicKeys));
  }

  private async trustNow(publicKeys: string[]): Promise<ApprovalKey[] | undefined> {
    const now = await this.get();
    const offered = now?.offered ?? [];
    if (!now || !publicKeys.length) return undefined;
    if (!publicKeys.every((p) => offered.some((k) => k.publicKey === p))) return undefined;
    const trusted = (k: ApprovalKey) =>
      publicKeys.includes(k.publicKey) || now.keys.some((t) => same(k, t));
    const keys = offered.filter(trusted);
    const rest = keys.length < offered.length;
    await this.write(now, { nodeId: now.nodeId, keys, ...(rest ? { offered } : {}) });
    return keys;
  }
}

/** Whether `signature` over `what`, which says its own `kind`, is that public key's. */
export function signedBy(publicKey: string, what: { kind: string }, signature: string): boolean {
  try {
    return verify(
      null,
      Buffer.from(canonicalJson(what), "utf8"),
      createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

/** What a grant lets through, for the log. */
const whatOf = (grant: ApprovalGrant) => ({
  ...(grant.kind === "cli"
    ? { cliServer: grant.server }
    : grant.kind === "service"
      ? { service: grant.host }
      : { connection: grant.connection }),
  tool: grant.tool,
});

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
  /** The server is the CLI's own, under this profile, and no connection. */
  own?: { cliProfile?: string };
  /** Calls of the service `server` is the host of, with that very key. */
  service?: { keyId: string };
};
export type Permit = { ok: true; grant: ApprovalGrant } | { ok: false; message: string };

const heldFile = z.object({
  held: z.array(
    z.object({
      grant: approvalGrant,
      used: z.number().int().min(0),
      /** The public key that signed it: once that is no longer trusted, neither is this. */
      key: approvalKey.shape.publicKey,
      /** Checked again when the file is read: what it says is no more than what was signed. */
      signature: approvalGrantMessage.shape.signature.optional(),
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

type SignedOperation = NonNullable<NanobotStart["operation"]>;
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
  /** What each turn or session asked for, by call: until when it counts, and the questions sent. */
  private readonly asked = new Map<string, Map<string, { until: number; ids: Set<string> }>>();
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
      /** The values kept here: a call that holds one is not told to the cloud. */
      kept?: () => Promise<HiddenValues>;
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
      // None named withdraws them all; a welcome without the field says nothing of them.
      if (keys) void this.next(() => this.noteKeys(keys)).catch(() => {});
    });
    node.on("approval.grant", (m) => this.next(() => this.take(m)));
    node.on("approval.answer", (m) => {
      // Also one that comes after its call stopped waiting.
      if (m.status === "refused") this.unask(m.requestId);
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
    if (kept?.nodeId !== this.options.nodeId) return [];
    const { keys, changed } = kept;
    const names = (some: ApprovalKey[]) =>
      some.map((k) => `${k.id} ${k.publicKey}`).join(", ") || "none";
    const now = `${names(keys)} ${changed?.at}`;
    if (now !== this.logged) {
      // Said by the file, so one made while the node was stopped is on record too.
      this.log.info("approval keys trusted", {
        keys: names(keys),
        ...(changed ? { since: changed.at, before: names(changed.before) } : {}),
      });
      this.logged = now;
    }
    return keys;
  }

  private async read(): Promise<Held> {
    if (!this.loaded) {
      const data = await readJson(this.options.path);
      const { held, spent } = data === undefined ? { held: [], spent: {} } : heldFile.parse(data);
      const signed = held.filter((h) => h.signature && signedBy(h.key, h.grant, h.signature));
      if (signed.length < held.length)
        this.log.warn("dropped approvals kept here with no signature that matches", {
          approvals: held.length - signed.length,
        });
      this.loaded = { held: signed, spent };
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

  /**
   * Uses a signed grant once: on disk before this settles, in the same lane as the welcome that
   * pins its key. False when it is not good here now, or was used before.
   */
  private claimOnce(
    { grant, keyId, signature }: SignedSpecialistGrant | SignedMissionTools | SignedOperation,
    /** What it is kept by; ":" cannot occur in a connection grant's id. */
    as: string,
    /** The longest it may live, and how far ahead of this computer's clock it may begin. */
    { most, ahead = SKEW_MS, until }: { most: number; ahead?: number; until?: number },
  ): Promise<boolean> {
    return this.next(async () => {
      const key = (await this.trusted()).find((k) => k.id === keyId);
      if (
        !key ||
        grant.nodeId !== this.options.nodeId ||
        !signedBy(key.publicKey, grant, signature)
      )
        return false;
      const now = Date.now();
      const issued = Date.parse(grant.issuedAt);
      const expires = Date.parse(grant.expiresAt);
      if (!(issued <= now + ahead && now < expires && expires - issued <= most)) return false;
      const { held, spent } = await this.read();
      if (Object.hasOwn(spent, as) || Object.keys(spent).length >= MAX_SPENT) return false;
      await this.save({ held, spent: { ...spent, [as]: until ?? expires } });
      return true;
    });
  }

  /** Uses a fixed operation's approval. Its run is kept beyond the reconnect window too. */
  claimOperation(operation: SignedOperation): Promise<boolean> {
    return this.claimOnce(operation, `nanobot:${operation.grant.runId}`, {
      most: 300_000,
      ahead: 0,
      until: Date.now() + 75 * 60_000,
    });
  }

  /** Uses the operator's click for a Specialist. */
  claimSpecialist(signed: SignedSpecialistGrant): Promise<boolean> {
    return this.claimOnce(signed, `specialist:${signed.grant.id}`, { most: SPECIALIST_GRANT_MS });
  }

  /** Uses the operator's approval of a mission's tools, for one attempt of one run. */
  claimMissionTools(signed: SignedMissionTools): Promise<boolean> {
    const { id, expiresAt } = signed.grant;
    return this.claimOnce(signed, `mission:${id}`, {
      most: MISSION_TOOLS_GRANT_MS,
      // Kept past its time too, for a clock that is set back.
      until: Date.parse(expiresAt) + SKEW_MS,
    });
  }

  /** Why an approval signed with `key` is not one, or undefined when it is. */
  private faultOf(message: ApprovalGrantMessage, key: ApprovalKey | undefined): string | undefined {
    const { grant, signature } = message;
    if (!key)
      return "its key is not the one this node trusts; if devpit Agents changed it, the operator runs on this computer: devpit-node approvals";
    if (!signedBy(key.publicKey, grant, signature)) return "its signature does not match";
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
      const { signature } = message;
      const entry = { grant, used: 0, key: key.publicKey, signature };
      await this.save({ held: [...held, entry], spent });
      this.log.info("approval received", {
        grantId: grant.id,
        agentId: grant.agentId,
        ...whatOf(grant),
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
        (grant.kind === "service"
          ? grant.host === call.server &&
            grant.keyId === call.service?.keyId &&
            grant.taskId === call.taskId
          : !call.service) &&
        (grant.kind === "service" ||
          (grant.kind === "cli"
            ? call.own !== undefined &&
              grant.server === call.server &&
              grant.cliProfile === call.own.cliProfile
            : !call.own &&
              (grant.server ?? CONNECTIONS_NAME) === call.server &&
              (grant.sessionId ?? call.sessionId) === call.sessionId)) &&
        grant.tool === call.tool &&
        (grant.argsDigest ?? digest) === digest &&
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
      ...whatOf(grant),
      basis: grant.basis.ref,
      by: grant.basis.by,
    });
    return grant;
  }

  /**
   * Counts a question about this call; false when its turn or session has too
   * many waiting on the operator. What an agent reads can steer it, and a flood
   * of questions is how a click is won by tiredness. One the cloud did not
   * answer in time counts too: the operator may well be looking at it.
   */
  private ask(call: WantedCall, key: string, requestId: string): boolean {
    const now = Date.now();
    for (const [who, calls] of this.asked) {
      for (const [each, { until }] of calls) if (until <= now) calls.delete(each);
      if (!calls.size) this.asked.delete(who);
    }
    const who = call.sessionId ?? call.turnId ?? call.agentId;
    const calls = this.asked.get(who) ?? new Map();
    if (!calls.has(key) && calls.size >= MAX_ASKED) return false;
    const ids = new Set(calls.get(key)?.ids).add(requestId);
    calls.set(key, { until: now + APPROVAL_MAX_MS, ids });
    this.asked.set(who, calls);
    return true;
  }

  /** A question the operator has no card for. */
  private unask(requestId: string): void {
    for (const calls of this.asked.values())
      for (const [key, { ids }] of calls) if (ids.delete(requestId) && !ids.size) calls.delete(key);
  }

  /** Whether this call may go out now; when not, what its agent reads instead of a result. */
  async permit(call: WantedCall): Promise<Permit> {
    const digest = digestOf(call.args);
    const key = `${call.own ? "cli:" : call.service ? "service:" : ""}${call.server}:${call.tool}:${digest}`;
    const no = (message: string): Permit => ({ ok: false, message });
    const held = await this.next(() => this.claim(call, digest));
    if (held) {
      this.asked.get(call.sessionId ?? call.turnId ?? call.agentId)?.delete(key);
      return { ok: true, grant: held };
    }
    // What is approved is what runs, so nothing of it is hidden: it is not asked for at all.
    if ((await this.options.kept?.())?.holds(call.args))
      return no(
        `${call.tool} did not run: its arguments hold a key kept on this computer, which is never sent to devpit Agents. Leave it out.`,
      );
    if (Buffer.byteLength(JSON.stringify(call.args)) > APPROVAL_ARGS_MAX_BYTES)
      return no(
        `${call.tool} did not run: it needs the operator's approval, and its arguments are over ${APPROVAL_ARGS_MAX_BYTES / 1024} KB, too large to show them. Make them smaller.`,
      );
    const { node } = this.options;
    const unsure = no(
      `${call.tool} needs the operator's approval and devpit Agents did not answer, so it did not run. Try again in a moment.`,
    );
    if (!node.connection.online) return unsure;
    if (call.own && !node.cloudCan(CLI_CONNECTORS))
      return no(`${call.tool} did not run: devpit Agents cannot ask the operator about it yet.`);
    if (call.service && !node.cloudCan(ACTIONS_LOCAL))
      return no(`${call.tool} did not run: devpit Agents cannot ask the operator about it yet.`);
    const requestId = `rq-${randomBytes(12).toString("hex")}`;
    if (!this.ask(call, key, requestId)) {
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
          action: call.service
            ? {
                kind: "service",
                host: call.server,
                keyId: call.service.keyId,
                tool: call.tool,
                argsDigest: digest,
              }
            : {
                ...(call.own
                  ? { kind: "cli" as const, ...call.own }
                  : { kind: "connection" as const }),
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
        this.unask(requestId);
        const given = await this.next(() => this.claim(call, digest));
        return given
          ? { ok: true, grant: given }
          : no(`${call.tool} did not run: the approval that came is not for this call.`);
      }
      if (answer.kind === "refused")
        return no(answer.message ?? `${call.tool} did not run: this agent may not use it.`);
      return no(
        `${call.tool} writes to an outside service, so it did not run. The operator was asked to approve it, with exactly these arguments, and their answer comes to you here. Go on with what does not depend on it, or end your turn; do not call it again before they answer.${answer.message ? ` ${answer.message}` : ""}`,
      );
    } finally {
      clearTimeout(timer);
      this.waiting.delete(requestId);
    }
  }
}
