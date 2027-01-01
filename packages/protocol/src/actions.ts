import { z } from "zod";
import { cliProfileName, entityId, instant, label, message } from "./envelope.ts";
import { cliName, mcpServer } from "./messages.ts";
import { serviceHeader, serviceHost, servicePath } from "./services.ts";

/**
 * Since 1.2, in `hello.capabilities` and `welcome.capabilities`: what only the person can do is an
 * action on their own computer (`action.ask`, `action.drop`, `action.state`), and the tool
 * `action_ask` is answered.
 */
export const ACTIONS_LOCAL = "actions.local";

const line = (max: number) => label(max).pipe(z.string().min(1));

/** The name of a local secret, as `${secret:NAME}` has it. */
export const secretName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);

/** What it wants: a key an http server of the agent's profile names, a service's, or a login. */
export const actionWanted = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("secret"),
    /** As the profile has it: the node reads from it where the key goes. */
    server: mcpServer.refine((s) => s.transport === "http", { message: "an http server" }),
    key: secretName,
  }),
  z.object({
    kind: z.literal("service"),
    /** The agent's suggestion: the person confirms it on the page. */
    host: serviceHost,
    /** Without it, `Authorization: Bearer`. */
    header: serviceHeader.optional(),
    /** A path to read, to check the key. */
    check: servicePath.optional(),
    /** Whose work the key is for: this agent's alone. */
    agentId: entityId,
    taskId: entityId,
  }),
  z.object({
    kind: z.literal("login"),
    cli: cliName,
    cliProfile: cliProfileName.optional(),
  }),
]);

/**
 * Cloud → node: something only the person can do, on this computer's own page. Sent again after
 * each `welcome` while it waits; the first one of an id is the one that counts.
 */
export const actionAsk = message("action.ask", {
  actionId: entityId,
  /** The agent's name, title and reason are its words or the operator's: data. */
  agent: line(120),
  title: line(160),
  why: label(600).optional(),
  wanted: actionWanted,
  expiresAt: instant,
});

/**
 * Cloud → node: the action ended or is not wanted any more. With `key`, what was kept for a
 * service ends too: `task`, as the one it was for is over, unless the person gave it to all the
 * work of the agent; `all`, as the agent is gone. Nothing the cloud says makes it last longer.
 */
export const actionDrop = message("action.drop", {
  actionId: entityId,
  key: z.enum(["task", "all"]).optional(),
});

/** Why an action cannot be done on this node. Never what anything answered. */
export const actionFault = z.enum([
  /** The server takes the key in a way, or at an address, the page does not serve. */
  "not_offered",
  /** That name is already a key of another address or of an allowed program. */
  "name_taken",
  /** It is the key of an engine. */
  "reserved",
  "no_account",
  "failed",
]);

/**
 * Node → cloud: how an action stands. `done` only once the node read in its own store, or from
 * the CLI, that it is; `unchecked`, kept and not proven. Nothing else of it leaves the computer.
 */
export const actionState = message("action.state", {
  actionId: entityId,
  state: z.enum(["waiting", "done", "unchecked", "declined", "failed"]),
  fault: actionFault.optional(),
});

export type ActionWanted = z.infer<typeof actionWanted>;
export type ActionAsk = z.infer<typeof actionAsk>;
export type ActionDrop = z.infer<typeof actionDrop>;
export type ActionFault = z.infer<typeof actionFault>;
export type ActionState = z.infer<typeof actionState>;
