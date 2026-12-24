import type { ClaudeServer, McpConfig } from "../mcp/config.ts";
import { toolPrefix } from "../mcp/names.ts";
import { CODEX_KEY, SecretStore } from "../secrets.ts";

/** Where the key is in the process: no program that Codex starts is given it. */
export const KEY_VAR = "DEVPIT_CODEX_KEY";

/** Whether this computer keeps a key for Codex: all that is told of it. */
export const keepsCodexKey = async (paths: { secrets: string }): Promise<boolean> =>
  Boolean(await new SecretStore(paths.secrets).get(CODEX_KEY).catch(() => undefined));

/** The oldest Codex whose settings the node knows how to hold. */
export const MIN_CODEX = "0.177.0";
/** The newest one `real-codex.test.ts` was run with. */
export const TESTED_CODEX = "0.177.4";

const PROVIDER = "devpit_openai";
const PERMISSIONS = "devpit";

/** Every way Codex has to do something itself, and what adds to its prompt: an agent has only its MCP tools. */
const OFF = [
  "shell_tool",
  "unified_exec",
  "shell_snapshot",
  "view_image",
  "apps",
  "plugins",
  "remote_plugin",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "goals",
  "hooks",
  "memories",
  "tool_suggest",
  "sleep_tool",
  "model_catalog_lookup",
  "model_catalog_in_context",
  "skill_mcp_dependency_install",
  "workspace_dependencies",
  "code_mode_host",
  "defer_async_user_messaging",
  "multi_agent",
  "multi_agent_v2",
  "code_mode",
  "code_mode_only",
  "standalone_web_search",
  "request_permissions_tool",
];

/**
 * What takes from each model the tools that come with it, and gives it the MCP ones
 * directly: as Codex has them, most reach a tool only through code they run.
 */
const PLAIN = {
  tool_mode: null,
  shell_type: "disabled",
  apply_patch_tool_type: null,
  experimental_supported_tools: [],
  multi_agent_version: null,
  node_repl_disabled: true,
};

/** Codex's own list of models, as the node has it use them; undefined when it is not one. */
export function plainModels(listed: string): { text: string; names: string[] } | undefined {
  try {
    const { models } = JSON.parse(listed) as { models: { slug: string }[] };
    const names = models.map(({ slug }) => slug);
    if (!names.length || names.some((name) => typeof name !== "string")) return undefined;
    return {
      text: JSON.stringify({ models: models.map((model) => ({ ...model, ...PLAIN })) }),
      names,
    };
  } catch {
    return undefined;
  }
}

/** What every process runs with (Codex 0.177.4). Reading is denied too, should a tool be left. */
const HELD: Record<string, unknown> = {
  approval_policy: "never",
  web_search: "disabled",
  default_permissions: PERMISSIONS,
  [`permissions.${PERMISSIONS}.filesystem`]: { ":minimal": "read" },
  [`permissions.${PERMISSIONS}.network`]: { enabled: false },
  "agents.enabled": false,
  // Never the keyring, where the logins of the person's own Codex are.
  mcp_oauth_credentials_store: "file",
  cli_auth_credentials_store: "file",
  ...Object.fromEntries(OFF.map((name) => [`features.${name}`, false])),
};

const REST: Record<string, unknown> = {
  project_doc_max_bytes: 0,
  include_environment_context: false,
  include_permissions_instructions: false,
  "skills.include_instructions": false,
  "skills.bundled.enabled": false,
  "analytics.enabled": false,
  check_for_update_on_startup: false,
  "history.persistence": "none",
};

const toml = (value: unknown): string =>
  value && typeof value === "object"
    ? `{ ${Object.entries(value)
        .map(([key, each]) => `${JSON.stringify(key)} = ${toml(each)}`)
        .join(", ")} }`
    : JSON.stringify(value);

/** Where the models are, and the file that lists them. */
export type Place = { models: string; baseUrl?: string | undefined };

const held = ({ models, baseUrl = "https://api.openai.com/v1" }: Place) => ({
  ...HELD,
  model_catalog_json: models,
  model_provider: PROVIDER,
  [`model_providers.${PROVIDER}`]: {
    name: "OpenAI API key",
    base_url: baseUrl,
    wire_api: "responses",
    env_key: KEY_VAR,
  },
});

/** The `config.toml` of the node's own Codex folder. The key is named, never written. */
export function codexConfig(place: Place): string {
  return `${Object.entries({ ...held(place), ...REST })
    .map(([key, value]) => `${key} = ${toml(value)}`)
    .join("\n")}\n`;
}

/** What Codex says it runs with that is not what the node set: a computer's own rules may win. */
export function notHeld(config: unknown, place: Place): string[] {
  const at = (path: string) =>
    path
      .split(".")
      .reduce<unknown>((value, key) => (value as Record<string, unknown> | null)?.[key], config);
  // It tells more of a profile than was set, so only what was set is compared.
  const same = (is: unknown, set: unknown): boolean =>
    set && typeof set === "object"
      ? Object.entries(set).every(([key, value]) =>
          same((is as Record<string, unknown> | null | undefined)?.[key], value),
        )
      : is === set;
  const provider = `model_providers.${PROVIDER}`;
  const ours = held(place);
  return [
    ...Object.entries(ours)
      .filter(([path, value]) => !same(at(path), value))
      .map(([path]) => path),
    ...Object.keys(Object(at(`permissions.${PERMISSIONS}.filesystem`)))
      .filter((path) => path !== ":minimal" && path !== "glob_scan_max_depth")
      .map(() => "filesystem"),
    // What else it says of the provider it leaves unset, so a value there is not the node's.
    ...Object.entries(Object(at(provider)))
      .filter(([key, value]) => !(key in ours[provider]) && value !== null && value !== false)
      .map(() => provider),
  ];
}

/**
 * What its list of features has on that the node turned off: its settings may say otherwise.
 * `unified_exec` is listed as on whatever is set, and is nothing without `shell_tool`,
 * which has to be there: a list without it is not one the node can read.
 */
export function stillOn(features: unknown[]): string[] {
  const on = new Set<unknown>(["shell_tool"]);
  for (const each of features) {
    const { name, enabled } = Object(each) as { name?: unknown; enabled?: unknown };
    if (enabled === false) on.delete(name);
  }
  for (const each of features) {
    const { name, enabled } = Object(each) as { name?: unknown; enabled?: unknown };
    if (enabled !== false) on.add(name);
  }
  return OFF.filter((name) => name !== "unified_exec" && on.has(name)).map((n) => `features.${n}`);
}

/** Which tools of each server it may use: all of `whole`, and those `named`, by `mcp__SERVER__TOOL`. */
export type Allowed = { whole: string[]; named: string[] };

/** The servers the node wrote, as Codex reads them. Their tools run unasked, as in any turn. */
export function codexServers(
  { mcpServers }: McpConfig,
  { whole, named }: Allowed,
  home: string | undefined,
): Record<string, object> {
  const servers = Object.entries(mcpServers).map(([name, server]) => {
    const prefix = toolPrefix(name);
    const tools = named.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length));
    return [
      name,
      {
        ...reached(server, home),
        default_tools_approval_mode: "approve",
        // One that a run counts on is there before it begins.
        required: name === "devpit" || tools.length > 0,
        startup_timeout_sec: 30,
        tool_timeout_sec: 1800,
        ...(whole.includes(name) ? {} : { enabled_tools: tools }),
      },
    ];
  });
  return Object.fromEntries(servers);
}

function reached(server: ClaudeServer, home: string | undefined): object {
  if (server.type === "http") return { url: server.url, http_headers: server.headers };
  const { command, args, env } = server;
  // Codex runs with a home of the node's; what the person allowed runs with theirs.
  return { command, args, env: { ...(home ? { HOME: home } : {}), ...env } };
}
