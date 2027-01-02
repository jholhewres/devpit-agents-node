import {
  ACTIONS_LOCAL,
  type ActionAsk,
  type ActionState,
  type ActionWanted,
  PROTOCOL_MAJOR,
} from "@devpit/protocol";
import { type Logger, silentLogger } from "../logger.ts";
import type { McpCommands } from "../mcp/commands.ts";
import type { DevpitNode } from "../node.ts";
import type { SecretStore } from "../secrets.ts";
import type { ServiceKeys } from "../services/store.ts";
import { watchChanges } from "../watch.ts";
import { keyPlace, takenElsewhere } from "./key.ts";
import type { ActionEnding, ActionStore } from "./store.ts";

type Login = Extract<ActionWanted, { kind: "login" }>;
export type ActionsOptions = {
  node: Pick<DevpitNode, "announce" | "on" | "send">;
  store: ActionStore;
  secrets: SecretStore;
  commands: McpCommands;
  services: ServiceKeys;
  /** Whether a CLI is logged in, by its own status; undefined when there is no such account. */
  loggedIn: (login: Login) => Promise<boolean | undefined>;
  logger?: Logger;
  /** How often it looks by itself. */
  lookMs?: number;
};

const LOOK_MS = 30_000;

/**
 * What only the person can do, kept for the node's page, and how it ended, told to the cloud.
 * The cloud sends each one again after every welcome, and hears how it stands again.
 */
export class Actions {
  private readonly log: Logger;
  private readonly told = new Map<string, string>();
  private stopWatching: (() => void) | undefined;
  private stopped = false;
  private readonly timer: ReturnType<typeof setInterval>;
  private lane: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ActionsOptions) {
    this.log = options.logger ?? silentLogger;
    const { node, store } = options;
    node.announce(ACTIONS_LOCAL);
    node.on("action.ask", (ask) => this.next(() => this.take(ask)));
    node.on("action.drop", ({ actionId, key }) =>
      this.next(async () => {
        this.told.delete(actionId);
        await store.drop(actionId);
        if (key) await options.services.ended(actionId, key);
      }),
    );
    this.timer = setInterval(() => void this.look(), options.lookMs ?? LOOK_MS);
    this.timer.unref?.();
  }

  private next(work: () => Promise<void>): Promise<void> {
    const run = this.lane.then(work).catch((error: Error) => {
      this.log.error("an action of the person's failed on the node", { error: error.message });
    });
    this.lane = run;
    return run;
  }

  private async take(ask: ActionAsk): Promise<void> {
    const { store } = this.options;
    const id = ask.actionId;
    if (!(await store.keep(ask))) return this.tell(id, { state: "failed", fault: "failed" });
    // One left watching would keep the node's process from ending.
    if (!this.stopped) this.stopWatching ??= watchChanges(store.dir, () => void this.look());
    const kept = (await store.get(id)) ?? ask;
    if (!(await store.ending(id))) {
      const fault = await this.faultOf(kept.wanted);
      if (fault) await store.end(id, { state: "failed", fault });
      this.log.info("the person is asked to act", { actionId: id, kind: kept.wanted.kind });
    }
    this.told.delete(id);
    await this.say(kept);
  }

  private async faultOf(wanted: ActionWanted): Promise<ActionEnding["fault"]> {
    const { secrets, commands } = this.options;
    if (wanted.kind === "login")
      return (await this.options.loggedIn(wanted)) === undefined ? "no_account" : undefined;
    if (wanted.kind === "service") return undefined;
    const place = keyPlace(wanted);
    if ("fault" in place) return place.fault;
    return (await takenElsewhere(wanted.key, place.origin, secrets, commands))
      ? "name_taken"
      : undefined;
  }

  /** Looks at what the page left, and at the logins that are waited for. */
  look(): Promise<void> {
    return this.next(async () => {
      for (const kept of [this.options.services, this.options.secrets])
        await kept.tidy().catch((error: Error) => {
          this.log.error("the keys kept here could not be read", { error: error.message });
        });
      for (const id of await this.options.store.ids()) {
        const ask = await this.options.store.get(id);
        if (!ask) continue;
        // The cloud says so by itself; one it forgot is not kept for good.
        if (Date.parse(ask.expiresAt) < Date.now() - 86_400_000) await this.options.store.drop(id);
        else await this.say(ask);
      }
    });
  }

  private async say(ask: ActionAsk): Promise<void> {
    const { store } = this.options;
    let end = await store.ending(ask.actionId);
    if (!end && ask.wanted.kind === "login" && (await this.options.loggedIn(ask.wanted))) {
      await store.end(ask.actionId, { state: "done" });
      end = await store.ending(ask.actionId);
    }
    if (!end) return this.tell(ask.actionId, { state: "waiting" });
    const { state, fault } = end;
    // The page's word is not enough: what it says was kept is looked for here.
    const kept = (state !== "done" && state !== "unchecked") || (await this.isThere(ask));
    this.tell(
      ask.actionId,
      kept ? { state, ...(fault ? { fault } : {}) } : { state: "failed", fault: "failed" },
    );
  }

  private async isThere({ actionId, wanted }: ActionAsk): Promise<boolean> {
    if (wanted.kind === "service") return this.options.services.has(actionId);
    if (wanted.kind === "login") return (await this.options.loggedIn(wanted)) === true;
    const place = keyPlace(wanted);
    return (
      !("fault" in place) && (await this.options.secrets.origins(wanted.key)).includes(place.origin)
    );
  }

  /** Once for each way it stands, until the cloud asks again. */
  private tell(actionId: string, how: Pick<ActionState, "state" | "fault">): void {
    const said = `${how.state} ${how.fault ?? ""}`;
    if (this.told.get(actionId) === said) return;
    this.told.set(actionId, said);
    this.options.node.send({ v: PROTOCOL_MAJOR, type: "action.state", actionId, ...how });
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.stopWatching?.();
  }
}
