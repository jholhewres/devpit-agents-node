import { resolve } from "node:path";
import type { Command } from "../context.ts";
import {
  careful,
  changeSetting,
  opensLogins,
  readSettings,
  SETTING_KEYS,
} from "../local-settings.ts";
import { setAutostart } from "./service.ts";

const USAGE = `Usage: devpit-node config <show [--json] | set KEY VALUE>
Keys: autostart (on or off), ${SETTING_KEYS.join(", ")}`;

const shown = (value: unknown): string => {
  if (Array.isArray(value)) return value.length ? value.join("\n  ") : "none";
  if (typeof value === "boolean") return value ? "allow" : "deny";
  return value === null ? "default" : String(value);
};

/** The settings only this computer changes, all in one place. */
export const configCommand: Command = async (args, ctx) => {
  const [action = "show", key, value, ...rest] = args;
  if (action === "show" && (key === undefined || key === "--json") && value === undefined) {
    const settings = await readSettings(ctx);
    if (key === "--json") ctx.out(JSON.stringify(settings, null, 2));
    else
      for (const [name, set] of Object.entries(settings)) {
        const many = Array.isArray(set) && set.length > 0;
        ctx.out(many ? `${name}\n  ${shown(set)}` : `${name.padEnd(20)} ${shown(set)}`);
      }
    return 0;
  }
  if (action !== "set" || key === undefined || value === undefined || rest.length) {
    ctx.err(USAGE);
    return 2;
  }
  // In a shell a folder may be given relative to where it is run.
  const named = key === "claude-profiles.add" ? value.indexOf("=") + 1 : 0;
  const path =
    /^(folders|project-accounts|trusted-folders)\.(add|remove)$/.test(key) ||
    (key === "claude-profile" && value !== "default");
  const given = path
    ? resolve(value)
    : named
      ? value.slice(0, named) + resolve(value.slice(named))
      : value;
  const logins = key === "folders.add" ? opensLogins(ctx, given) : undefined;
  // The system keeps this one, not a file of the node's.
  const result =
    key === "autostart" ? await setAutostart(ctx, given) : await changeSetting(ctx, key, given);
  if (!result.ok) {
    ctx.err(result.reason);
    return 1;
  }
  ctx.out(`Set ${key}.${result.note ? ` ${result.note}` : ""}`);
  if (logins) ctx.err(careful(logins));
  return 0;
};
