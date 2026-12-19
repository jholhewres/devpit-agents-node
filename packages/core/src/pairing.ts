import {
  type GrantResponse,
  grantResponse,
  httpError,
  PAIRING_PATHS,
  PROTOCOL_VERSION,
  parseWith,
  pollResponse,
} from "@devpit/protocol";
import { type CloudEndpoint, cloudEndpoint } from "./config.ts";
import {
  type Credentials,
  credentials,
  generateNodeKey,
  saveCredentials,
  saveNodeKey,
} from "./credentials.ts";
import type { NodePaths } from "./paths.ts";

export type PairingCode = Pick<
  GrantResponse,
  "userCode" | "verificationUri" | "verificationUriComplete" | "expiresIn"
>;

export type PairOptions = {
  endpoint: CloudEndpoint;
  paths: NodePaths;
  name: string;
  version: string;
  os: "linux" | "darwin" | "windows";
  arch: "x64" | "arm64";
  /** Shows the operator the code to approve. Never given the poll secret. */
  onCode: (code: PairingCode) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  /** How long one grant or poll request may take (default 30 s). */
  requestTimeoutMs?: number;
};

export type PairFailure =
  | "denied"
  | "expired"
  | "unreachable"
  | "refused"
  | "invalid_response"
  | "cancelled";
export type PairResult =
  | { ok: true; credentials: Credentials }
  | { ok: false; reason: PairFailure; message: string };

/** The most a grant or poll answer may weigh; a larger one is refused unread. */
export const MAX_ANSWER_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

/** Waits, or stops early when the signal aborts (Ctrl-C). */
const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

const fail = (reason: PairFailure, message: string): PairResult => ({ ok: false, reason, message });
const CANCELLED = () => fail("cancelled", "Pairing cancelled.");
const EXPIRED = () => fail("expired", "The pairing code expired before it was approved.");

/** Reads at most `limit` bytes of a body; undefined when it is larger. */
async function boundedText(response: Response, limit: number): Promise<string | undefined> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function postJson(
  doFetch: typeof fetch,
  url: string,
  body: unknown,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{ status: number; data: unknown }> {
  // Every request has its own deadline, so a cloud that never answers cannot hold pairing.
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await boundedText(response, MAX_ANSWER_BYTES);
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  return { status: response.status, data };
}

function errorText(data: unknown): string {
  const parsed = parseWith(httpError, data);
  return parsed.ok ? parsed.value.error : "unexpected answer";
}

/**
 * Pairs this node through a device grant (ADR-0011): asks for a grant, shows
 * its code, polls until the operator approves it on the web, then stores the
 * key and credentials (0600). Nothing is written unless the grant is approved.
 */
export async function pair(options: PairOptions): Promise<PairResult> {
  // Any account on this computer can listen on the local default port: pair with it only when named.
  if (options.endpoint.implicit) {
    return fail(
      "refused",
      `No cloud was named. To pair with a devpit Agents server on this computer, run: devpit-node --env dev pair --cloud ${options.endpoint.ws}`,
    );
  }
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  // A cloud the node could not store is refused before the cloud issues anything,
  // and every request goes to the base that cloud names, never a separate one.
  if (
    !credentials.shape.cloud.safeParse(options.endpoint.ws).success ||
    cloudEndpoint(options.endpoint.ws).http !== options.endpoint.http
  ) {
    return fail("refused", `Not a cloud URL this node can pair with: ${options.endpoint.ws}`);
  }
  const key = generateNodeKey();

  let grant: GrantResponse;
  try {
    const answer = await postJson(
      doFetch,
      `${options.endpoint.http}${PAIRING_PATHS.grants}`,
      {
        protocol: PROTOCOL_VERSION,
        publicKey: key.publicKey,
        name: options.name,
        os: options.os,
        arch: options.arch,
        version: options.version,
      },
      options.signal,
      timeoutMs,
    );
    if (answer.status < 200 || answer.status >= 300) {
      return fail("refused", `The cloud refused the grant: ${errorText(answer.data)}`);
    }
    const parsed = parseWith(grantResponse, answer.data);
    if (!parsed.ok) {
      return fail("invalid_response", "The cloud answered the grant in an unexpected shape.");
    }
    grant = parsed.value;
  } catch (error) {
    if (options.signal?.aborted) return CANCELLED();
    return fail("unreachable", `Could not reach the cloud: ${(error as Error).message}`);
  }

  options.onCode({
    userCode: grant.userCode,
    verificationUri: grant.verificationUri,
    verificationUriComplete: grant.verificationUriComplete,
    expiresIn: grant.expiresIn,
  });

  const deadline = now() + grant.expiresIn * 1000;
  let interval = grant.interval;
  while (now() < deadline) {
    await sleep(interval * 1000, options.signal);
    if (options.signal?.aborted) return CANCELLED();
    let answer: { status: number; data: unknown };
    try {
      answer = await postJson(
        doFetch,
        `${options.endpoint.http}${PAIRING_PATHS.poll}`,
        { grantId: grant.grantId, pollSecret: grant.pollSecret },
        options.signal,
        timeoutMs,
      );
    } catch {
      if (options.signal?.aborted) return CANCELLED();
      interval = Math.min(interval * 2, 60);
      continue;
    }
    if (answer.status === 429) {
      interval = Math.min(interval + 5, 60);
      continue;
    }
    if (answer.status < 200 || answer.status >= 300) {
      return fail("refused", `The cloud refused the poll: ${errorText(answer.data)}`);
    }
    const parsed = parseWith(pollResponse, answer.data);
    if (!parsed.ok) {
      return fail("invalid_response", "The cloud answered the poll in an unexpected shape.");
    }
    const poll = parsed.value;
    switch (poll.status) {
      case "pending":
        continue;
      case "slow_down":
        interval = Math.max(interval + 5, poll.interval);
        continue;
      case "denied":
        return fail("denied", "The pairing was denied on the web.");
      case "expired":
        return EXPIRED();
      case "approved": {
        // Checked before anything is written, so a refused value leaves no key behind.
        const checked = credentials.safeParse({
          nodeId: poll.nodeId,
          accountId: poll.accountId,
          token: poll.token,
          cloud: options.endpoint.ws,
          pairedAt: new Date(now()).toISOString(),
        });
        if (!checked.success) {
          return fail(
            "invalid_response",
            "The cloud approved the pairing with values the node cannot store.",
          );
        }
        const value: Credentials = checked.data;
        await saveNodeKey(options.paths, key);
        await saveCredentials(options.paths, value);
        return { ok: true, credentials: value };
      }
    }
  }
  return EXPIRED();
}
