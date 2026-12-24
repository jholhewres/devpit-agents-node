import type { ClaudeServer } from "../mcp/config.ts";

/** What the node must know of a CLI that speaks the Agent Client Protocol (ADR-0016). */
export type AcpManifest = {
  id: "opencode";
  /** As the operator knows it. */
  name: string;
  /** Its program, looked for on PATH and in these folders of the person's home. */
  program: string;
  folders: string[];
  /** The oldest version whose settings the node knows how to hold. */
  min: string;
  args: string[];
  /** The secret that holds the person's key for a provider of models. */
  keyOf(provider: string): string;
  isKey(secret: string): boolean;
  /** The provider in a model's name; undefined when it names none. */
  providerOf(model: string): string | undefined;
  /** All it is told by its environment, besides PATH, HOME and the language. */
  env(told: {
    prompt: string;
    model: string;
    provider: string;
    key: string;
    servers: Record<string, { url: string; headers: Record<string, string> }>;
  }): Record<string, string>;
  /** The server and the tool in the name it calls one by. */
  toolOf(name: string, servers: string[]): { server: string; tool: string } | undefined;
  /** The mode every conversation of the node's runs in. */
  mode: string;
};

/** The variable the key is in: no other of the person's keys is there. */
export const ACP_KEY_VAR = "DEVPIT_CLI_KEY";
const PROVIDER = /^[a-z0-9][a-z0-9-]{0,40}$/;

/**
 * OpenCode fills `{env:NAME}` and `{file:PATH}` in its settings before it reads them, the
 * agent's prompt included: written so, neither is there to fill.
 */
const literal = (settings: object) =>
  JSON.stringify(settings).replaceAll(/\{(?=env:|file:)/g, "\\u007b");

const rules = (effect: "allow" | "deny", actions: string[]) =>
  actions.map((action) => ({ action, resource: "*", effect }));

/** OpenCode, as of 2.6: nothing of its own but the model, the prompt and the servers given. */
export const OPENCODE: AcpManifest = {
  id: "opencode",
  name: "OpenCode",
  program: "opencode",
  folders: [".opencode/bin"],
  min: "2.6.0",
  args: ["acp"],
  keyOf: (provider) => `OPENCODE_${provider.toUpperCase().replaceAll("-", "_")}_KEY`,
  isKey: (secret) => /^OPENCODE_[A-Z0-9_]+_KEY$/.test(secret),
  providerOf: (model) => {
    const [provider = "", ...rest] = model.split("/");
    return rest.join("/") && PROVIDER.test(provider) ? provider : undefined;
  },
  env: ({ prompt, model, provider, key, servers }) => ({
    [ACP_KEY_VAR]: key,
    OPENCODE_CONFIG_CONTENT: literal({
      share: "disabled",
      update: "disable",
      automations: false,
      snapshots: false,
      formatter: false,
      lsp: false,
      plugins: [],
      instructions: [],
      providers: { [provider]: { env: [ACP_KEY_VAR] } },
      model,
      // Later rules win: nothing, and then the tools of the servers it is given.
      permissions: [
        ...rules("deny", ["*"]),
        ...rules(
          "allow",
          Object.keys(servers).map((name) => `${name}_*`),
        ),
      ],
      policies: [
        ...rules("deny", ["provider.use", "skill.use", "websearch.use"]),
        { action: "provider.use", resource: provider, effect: "allow" },
      ],
      default_agent: OPENCODE.mode,
      agents: {
        [OPENCODE.mode]: { mode: "primary", system: prompt },
        // Each would be one more call to the model, paid by the person.
        title: { disabled: true },
      },
      mcp: {
        servers: Object.fromEntries(
          Object.entries(servers).map(([name, { url, headers }]) => [
            name,
            // `codemode` would hide its tools behind code that the model writes.
            { type: "remote", url, headers, oauth: false, codemode: false, protocol: "legacy" },
          ]),
        ),
      },
    }),
  }),
  toolOf: (name, servers) => {
    const server = servers
      .filter((each) => name.startsWith(`${each}_`) && name.length > each.length + 1)
      .sort((a, b) => b.length - a.length)[0];
    return server ? { server, tool: name.slice(server.length + 1) } : undefined;
  },
  mode: "devpit",
};

/** The servers it is given, all remote: a program of the person's could not run closed in with it. */
export function remoteServers(
  servers: Record<string, ClaudeServer>,
):
  | { servers: Record<string, { url: string; headers: Record<string, string> }> }
  | { local: string } {
  const remote: Record<string, { url: string; headers: Record<string, string> }> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.type !== "http") return { local: name };
    remote[name] = { url: server.url, headers: server.headers };
  }
  return { servers: remote };
}
