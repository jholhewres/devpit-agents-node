import { createHash } from "node:crypto";
import {
  ActionStore,
  CallError,
  fitsHeader,
  KEY_DAYS,
  keyPlace,
  MCP_PROBE,
  McpCommands,
  offerKey,
  PermissionPolicy,
  type ReachOptions,
  readsOnly,
  requestOf,
  SecretStore,
  ServiceKeys,
  SHORTEST_KEY,
  takenElsewhere,
} from "@devpit/node-core";
import { type ActionAsk, serviceHeader } from "@devpit/protocol";
import type { CommandContext } from "./context.ts";
import { readLocalState } from "./local.ts";

/** Why nothing was kept; the page has its own words for each. */
export type NotKept =
  | "gone"
  | "changed"
  | "taken"
  | "not_a_key"
  | "too_short"
  | "not_confirmed"
  | "bad_header"
  | "closed"
  | "refused"
  | "unproven";
export type Kept = { ok: true; checked: boolean } | { ok: false; why: NotKept };
const no = (why: NotKept): Kept => ({ ok: false, why });

/** How a key of a service is to be used, as the person chose it on the page. */
export type ServiceChoice = {
  host: string;
  /** What they typed of the host, or that they ticked it. */
  confirm: string;
  header: string;
  days: string;
  allWork: boolean;
  reads: boolean;
  freeWrites: boolean;
};

/**
 * An action as it is on the screen: its id, and what it says. Another under the same id is
 * another, so nothing typed or ticked for one is ever taken for the other.
 */
const shownAs = (ask: ActionAsk) =>
  `${ask.actionId}~${createHash("sha256").update(JSON.stringify(ask)).digest("hex").slice(0, 32)}`;
/** A name inside the page's own sentence: it closes no quotes, and has something to be seen. */
function plainName(name: string): string {
  const plain = name
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[\p{Pi}\p{Pf}"ˮʼ′„‟″‴⁗ʺ˝״〝〞〟＂❛-❠🙶-🙸\u2800]/gu, "'")
    .replace(/'[\s']*'/g, "'")
    .trim();
  return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(plain) ? plain : "?";
}

/**
 * What only the person can do, for the page that asks them. The value of a key goes from here
 * to its one address and to its store: in no answer, log or error.
 */
export class ActionDesk {
  private readonly store: ActionStore;
  private readonly secrets: SecretStore;
  private readonly commands: McpCommands;
  private nodeId: string | undefined;
  private readonly services: ServiceKeys;

  constructor(
    private readonly ctx: CommandContext,
    private readonly reach: ReachOptions = {},
  ) {
    this.store = new ActionStore(ctx.paths.actions);
    this.secrets = new SecretStore(ctx.paths.secrets);
    this.commands = new McpCommands(ctx.paths.mcpCommands);
    this.services = new ServiceKeys(ctx.paths.services, () => this.nodeId);
  }

  /** The pairing may have changed since: a key is of the one it was typed in. */
  private async paired(): Promise<ServiceKeys> {
    this.nodeId = (await readLocalState(this.ctx)).credentials?.nodeId;
    return this.services;
  }

  async list() {
    const waiting = await this.store.waiting();
    if (!waiting.length) return [];
    const { ceiling } = await new PermissionPolicy(this.ctx.paths.permissions).get();
    const alone = ceiling === "auto" || ceiling === "full";
    const hosts = new Set((await this.keys()).map(({ host }) => host));
    const all = waiting.map(async (ask) => {
      const { agent, title, why, expiresAt, wanted } = ask;
      const said = { id: shownAs(ask), agent: plainName(agent), title, why, expiresAt };
      if (wanted.kind === "login")
        return { ...said, kind: wanted.kind, cli: wanted.cli, account: wanted.cliProfile };
      if (wanted.kind === "service") {
        const { kind, host, header, check } = wanted;
        return { ...said, kind, host, header, check, known: hosts.has(host), alone };
      }
      const place = keyPlace(wanted);
      if ("fault" in place) return undefined;
      const { url, origin, header } = place;
      const known = (await this.secrets.origins(wanted.key)).includes(origin);
      const { kind, key, server } = wanted;
      const host = new URL(url).host;
      return { ...said, kind, key, server: server.name, url, origin, host, header, known, alone };
    });
    return (await Promise.all(all)).filter((each) => each !== undefined);
  }

  /** The keys of services kept here, never their values. */
  async keys() {
    // One it may not read, as others can write it, leaves the page the rest.
    const keys = await (await this.paired()).list().catch(() => []);
    return keys.map((key) => ({ ...key, agent: plainName(key.agent) }));
  }

  async removeKey(id: string): Promise<{ ok: boolean }> {
    return { ok: await (await this.paired()).remove(id) };
  }

  /** The action that was on the screen, while it is the one that waits. */
  private async open(id: string) {
    return (await this.store.waiting()).find((ask) => shownAs(ask) === id);
  }

  /** Keeps a key for the address that was on the screen, once its server was asked about it. */
  async keep(id: string, origin: string, typed: string, sure: boolean): Promise<Kept> {
    const ask = await this.open(id);
    if (ask?.wanted.kind !== "secret") return no("gone");
    const { wanted } = ask;
    const place = keyPlace(wanted);
    if ("fault" in place || place.origin !== origin) return no("changed");
    const value = typed.trim();
    if (!fitsHeader(value)) return no("not_a_key");
    const taken = () => takenElsewhere(wanted.key, origin, this.secrets, this.commands);
    if (await taken()) return no("taken");
    const found = await this.offer(() => offerKey(place, value, MCP_PROBE, this.reach));
    if (found !== "proven" && !(found === "unproven" && sure)) return no(found);
    // The check took a while: what changed meanwhile counts.
    if (!(await this.open(id))) return no("gone");
    if (await taken()) return no("taken");
    await this.secrets.set(wanted.key, value, [origin]);
    await this.store.end(ask.actionId, { state: found === "proven" ? "done" : "unchecked" });
    return { ok: true, checked: found === "proven" };
  }

  /** Keeps the key of a service for the agent that asked, for what the person chose. */
  async keepService(
    id: string,
    typed: string,
    choice: ServiceChoice,
    sure: boolean,
    /** Told what was let, for the log: never the key. */
    tell: (what: string) => void = () => {},
  ): Promise<Kept> {
    const ask = await this.open(id);
    if (ask?.wanted.kind !== "service") return no("gone");
    const { host, check, agentId, taskId } = ask.wanted;
    if (choice.host !== host) return no("changed");
    const keys = await this.paired();
    // All of it: what stands before its end may be anyone's, and no list says where.
    if (choice.confirm.trim().toLowerCase() !== host) return no("not_confirmed");
    const header = choice.header.trim();
    if (header && !serviceHeader.safeParse(header).success) return no("bad_header");
    const value = typed.trim();
    if (!fitsHeader(value) || (!header && value.includes(" "))) return no("not_a_key");
    if (value.length < SHORTEST_KEY) return no("too_short");
    const days = KEY_DAYS.find((each) => String(each) === choice.days) ?? 7;
    const call = check ? { method: "GET" as const, path: check } : undefined;
    const found =
      call && readsOnly(call)
        ? await this.offer(() => {
            const { url, method, headers } = requestOf(host, call);
            const template = header ? "${secret:K}" : "Bearer ${secret:K}";
            const place = { url: url.href, header: header || "authorization", template };
            return offerKey(place, value, { method, headers }, this.reach);
          })
        : "unproven";
    if (found !== "proven" && !(found === "unproven" && sure)) return no(found);
    if (!(await this.open(id))) return no("gone");
    await keys.keep({
      id: ask.actionId,
      host,
      ...(header ? { header } : {}),
      value,
      agentId,
      agent: ask.agent,
      taskId,
      allWork: choice.allWork,
      reads: choice.reads,
      freeWrites: choice.freeWrites && choice.reads && !choice.allWork,
      days,
    });
    const freely = choice.freeWrites && choice.reads && !choice.allWork;
    const plain = (text: string) => text.replace(/[^\w-]/g, "");
    tell(
      `for ${host}: agent ${plain(agentId)}, ${choice.allWork ? "all its work" : `task ${plain(taskId)}`}, ${days} days, ${choice.reads ? "reads without a click" : "each read asks"}, ${freely ? "writes without a click for an hour" : "each write asks"}`,
    );
    await this.store.end(ask.actionId, { state: found === "proven" ? "done" : "unchecked" });
    return { ok: true, checked: found === "proven" };
  }

  private async offer(
    work: () => ReturnType<typeof offerKey>,
  ): Promise<"proven" | "refused" | "unproven" | "closed"> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof CallError) return "closed";
      throw error;
    }
  }

  async decline(id: string): Promise<{ ok: boolean }> {
    const ask = await this.open(id);
    if (!ask) return { ok: false };
    await this.store.end(ask.actionId, { state: "declined" });
    return { ok: true };
  }
}
