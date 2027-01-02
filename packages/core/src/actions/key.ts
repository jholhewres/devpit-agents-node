import { isIP } from "node:net";
import type { ActionFault, ActionWanted } from "@devpit/protocol";
import { OPENCODE } from "../acp/manifest.ts";
import type { McpCommands } from "../mcp/commands.ts";
import { CODEX_KEY, SECRET_NAME, type SecretStore } from "../secrets.ts";
import { CallError, callService, type ReachOptions } from "../web/call.ts";

/** Where a key goes, as the profile has it. */
export type KeyPlace = { url: string; origin: string; header: string; template: string };

const REF = /\$\{secret:([^}]*)\}/g;
/** What a header may carry. */
const HEADER_VALUE = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/;
/** Names of this computer or of the network it is on, whatever they lead to. */
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|arpa)\.?$/i;

/** Where anyone may have a name of their own: there the whole host says whose it is. */
const SHARED = new RegExp(
  `(?:^|\\.)(?:${[
    "workers.dev pages.dev fly.dev deno.dev deno.net web.app run.app firebaseapp.com appspot.com",
    "cloudfunctions.net googleapis.com withgoogle.com herokuapp.com vercel.app netlify.app",
    "onrender.com render.com railway.app ngrok.io ngrok.app ngrok.dev ngrok-free.app",
    "ngrok-free.dev trycloudflare.com azurewebsites.net azure-api.net azurefd.net azureedge.net",
    "cloudapp.net cloudapp.azure.com windows.net cloudfront.net amazonaws.com awsapprunner.com",
    "elasticbeanstalk.com wordpress.com myshopify.com replit.app replit.dev repl.co glitch.me",
    "surge.sh supabase.co lovable.app hf.space github.io gitlab.io bitbucket.io readthedocs.io",
    "r2.dev ondigitalocean.app firebaseio.com wixsite.com framer.app framer.website notion.site",
    "streamlit.app pythonanywhere.com duckdns.org co.com amazonaws.com.cn webflow.io wixstudio.com",
    "pipedream.net webhook.site requestbin.com requestbin.net beeceptor.com mockapi.io hookdeck.com",
    "requestcatcher.com mocky.io ngrok.com localtunnel.me localhost.run serveo.net pagekite.me",
    "interact.sh oast.pro oast.live oast.fun oast.site oast.online oast.me oastify.com",
    "burpcollaborator.net smee.io pipedream.com zrok.io bore.pub tunnelmole.net val.run",
    "uk.com us.com eu.com br.com cn.com de.com gb.net za.com ts.net loca.lt base44.app",
  ]
    .join(" ")
    .replaceAll(".", "\\.")
    .replaceAll(" ", "|")}|blogspot\\.[a-z.]+)$`,
);
/** The end of a host that says whose it is: what a look-alike puts something before. */
export function lastPart(host: string): string {
  if (SHARED.test(host)) return host;
  const parts = host.split(".");
  // `com.br`, `blog.br`, `co.uk`: under a country the last two may be anyone's.
  const end = parts.slice(parts.at(-1)?.length === 2 ? -3 : -2);
  // With more than one name before it, what anyone may have there is not told from the owner's.
  return parts.length - end.length > 1 ? host : end.join(".");
}

/** Whether a host is a name of the web's by its look; where it leads is checked at each call. */
export const webHost = (host: string): boolean =>
  !isIP(host.replace(/^\[|\]$/g, "")) && /\.[a-z0-9-]+$/i.test(host) && !LOCAL_NAME.test(host);

/** The one place a key may be typed for: an https server of the web, in one header. */
export function keyPlace({
  server,
  key,
}: Extract<ActionWanted, { kind: "secret" }>): KeyPlace | { fault: ActionFault } {
  const no = { fault: "not_offered" as const };
  if (server.transport !== "http") return no;
  if (key === CODEX_KEY || OPENCODE.isKey(key)) return { fault: "reserved" };
  if (!SECRET_NAME.test(key)) return no;
  const url = URL.parse(server.url);
  if (!url || url.protocol !== "https:" || !webHost(url.hostname) || server.url.includes("${"))
    return no;
  const held = Object.entries(server.headers).filter(([, value]) => value.includes("${"));
  const [header, template] = held[0] ?? [];
  if (held.length !== 1 || !header || !template) return no;
  const refs = [...template.matchAll(REF)].map((ref) => ref[1]);
  if (refs.length !== 1 || refs[0] !== key || template.replace(REF, "").includes("${")) return no;
  return { url: server.url, origin: url.origin, header, template };
}

/** Why a new value of this name would also go somewhere else. */
export async function takenElsewhere(
  key: string,
  origin: string,
  secrets: SecretStore,
  commands: McpCommands,
): Promise<boolean> {
  const origins = await secrets.origins(key);
  if (origins.some((each) => each !== origin)) return true;
  // One kept with no address is a program's, or not placed yet: it is not written over.
  if (!origins.length && (await secrets.get(key)) !== undefined) return true;
  const ref = `\${secret:${key}}`;
  return (await commands.list()).some(({ env }) =>
    Object.values(env).some((value) => value.includes(ref)),
  );
}

/** Whether a value can go in a header at all. */
export const fitsHeader = (value: string): boolean =>
  value.length <= 4096 && HEADER_VALUE.test(value);

/**
 * Whether a place asks for this key and takes it: `proven` only when it refuses a request
 * without it and not the same one with it. Nothing it answers is kept or told.
 */
export async function offerKey(
  place: { url: string; header: string; template: string },
  value: string,
  probe: { method: string; headers: Record<string, string>; body?: string },
  options: ReachOptions = {},
): Promise<"proven" | "refused" | "unproven"> {
  const url = new URL(place.url);
  const ask = async (key: Record<string, string>) =>
    (await callService({ url, ...probe, headers: { ...probe.headers, ...key } }, options)).status;
  const refuses = (status: number) => status === 401 || status === 403;
  try {
    const without = await ask({});
    const given = place.template.replace(REF, () => value);
    const status = await ask({ [place.header.toLowerCase()]: given });
    if (refuses(status)) return "refused";
    return refuses(without) && status >= 200 && status < 300 ? "proven" : "unproven";
  } catch (error) {
    // At an address that is not the web's it is not to be kept either.
    if (error instanceof CallError && error.code === "closed") throw error;
    return "unproven";
  }
}

/** What any MCP server answers first. */
export const MCP_PROBE = {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "devpit-node", version: "1" },
    },
  }),
};
