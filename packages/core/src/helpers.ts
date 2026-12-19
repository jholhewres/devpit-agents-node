/**
 * What a session's CLI starts over and over, or once for each session: its
 * hooks and its MCP proxy. They load this and nothing else of the node
 * (docs/runtime.md), so neither zod nor the protocol may be imported from here.
 */

export { type Attempts, tryAttempts } from "./people/probe.ts";
export { becomeScoped } from "./people/scope.ts";
export { guardCall } from "./sessions/guard.ts";
export { postBarred, postHook } from "./sessions/hook-client.ts";
export { runMcpProxy } from "./sessions/proxy.ts";
