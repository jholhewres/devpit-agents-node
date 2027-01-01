import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { isPublicAddress, ownNetworks } from "./address.ts";

/** Why a service was not called, in words of the node's own. */
export class CallError extends Error {
  constructor(
    readonly code: "closed" | "unreachable",
    message: string,
  ) {
    super(message);
  }
}

export type ServiceCall = {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
};
export type ServiceAnswer = {
  status: number;
  /** As its header has it, lower case; empty when it says none. */
  type: string;
  body: string;
  /** There was more of it than is here. */
  cut: boolean;
};
export type ReachOptions = {
  timeoutMs?: number;
  /** Of an answer's body; 0 reads none of it. */
  maxBytes?: number;
  signal?: AbortSignal;
  /** Every address a name has (tests). */
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Whether a service may be at an address (tests). */
  mayReach?: (address: string) => boolean;
  /** The certificate to trust besides the system's (tests). */
  ca?: string;
  /** The port to connect to in place of the address's own (tests). */
  port?: number;
};

const CALL_MS = 30_000;

/**
 * One request to a service of the web, over https. The name is looked up here, all its
 * addresses must be the internet's, and the connection goes to the very one that was checked,
 * so what goes with it reaches no other. A redirect is an answer, never followed; no proxy of
 * the environment's is used.
 */
export async function callService(
  { url, method, headers, body }: ServiceCall,
  options: ReachOptions = {},
): Promise<ServiceAnswer> {
  if (url.protocol !== "https:" || url.username || url.password)
    throw new CallError("closed", "Only an https address is called.");
  const within = AbortSignal.timeout(options.timeoutMs ?? CALL_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, within]) : within;
  const own = ownNetworks();
  const mayReach = options.mayReach ?? ((address) => isPublicAddress(address, own));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const unreachable = () => new CallError("unreachable", "The service could not be reached.");
  const find = options.lookup ?? ((name) => dnsLookup(name, { all: true }));
  const found = isIP(host)
    ? [{ address: host }]
    : await Promise.race([
        find(host),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(unreachable());
          signal.addEventListener("abort", () => reject(unreachable()), { once: true });
        }),
      ]).catch(() => {
        throw unreachable();
      });
  if (!found.length || !found.every(({ address }) => mayReach(address)))
    throw new CallError("closed", "That address is not one of the web's, so it was not called.");
  const at = (found.find(({ address }) => isIP(address) === 4) ?? found[0])?.address as string;
  const most = options.maxBytes ?? 0;
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: at,
        port: options.port ?? (Number(url.port) || 443),
        ...(isIP(host) ? {} : { servername: host }),
        ...(options.ca ? { ca: options.ca } : {}),
        // Whatever the environment says: only this proves who answers.
        rejectUnauthorized: true,
        method,
        path: `${url.pathname}${url.search}`,
        agent: false,
        signal,
        maxHeaderSize: 32 * 1024,
        headers: {
          ...headers,
          host: url.host,
          "user-agent": "devpit-node",
          "accept-encoding": "identity",
          ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }),
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        const end = (cut: boolean) => {
          res.destroy();
          resolve({
            status: res.statusCode ?? 0,
            type: (res.headers["content-type"] ?? "").toLowerCase(),
            body: Buffer.concat(parts).subarray(0, most).toString("utf8"),
            cut,
          });
        };
        if (!most) return end(false);
        res.on("data", (part: Buffer) => {
          parts.push(part);
          size += part.length;
          if (size > most) end(true);
        });
        res.on("end", () => end(false));
        res.on("error", () => reject(unreachable()));
      },
    );
    // Its message may name the address or quote what was sent.
    request.on("error", () => reject(unreachable()));
    request.end(body);
  });
}
