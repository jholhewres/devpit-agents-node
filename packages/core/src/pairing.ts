import {
  type GrantResponse,
  grantResponse,
  httpError,
  PAIRING_PATHS,
  PROTOCOL_VERSION,
  parseWith,
  pollResponse,
} from "@devpit/protocol";
import type { CloudEndpoint } from "./config.ts";
import { type Credentials, generateNodeKey, saveCredentials, saveNodeKey } from "./credentials.ts";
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
  os: "linux" | "darwin";
  arch: "x64" | "arm64";
  /** Shows the operator the code to approve. Never given the poll secret. */
  onCode: (code: PairingCode) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
};

export type PairFailure = "denied" | "expired" | "refused" | "invalid_response" | "cancelled";
export type PairResult =
  | { ok: true; credentials: Credentials }
  | { ok: false; reason: PairFailure; message: string };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function postJson(
  doFetch: typeof fetch,
  url: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown }> {
  const response = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    ...(signal ? { signal } : {}),
  });
  const text = await response.text();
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
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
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
    );
    if (answer.status < 200 || answer.status >= 300) {
      return {
        ok: false,
        reason: "refused",
        message: `The cloud refused the grant: ${errorText(answer.data)}`,
      };
    }
    const parsed = parseWith(grantResponse, answer.data);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: "invalid_response",
        message: "The cloud answered the grant in an unexpected shape.",
      };
    }
    grant = parsed.value;
  } catch (error) {
    if (options.signal?.aborted)
      return { ok: false, reason: "cancelled", message: "Pairing cancelled." };
    return {
      ok: false,
      reason: "refused",
      message: `Could not reach the cloud: ${(error as Error).message}`,
    };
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
    await sleep(interval * 1000);
    if (options.signal?.aborted)
      return { ok: false, reason: "cancelled", message: "Pairing cancelled." };
    let answer: { status: number; data: unknown };
    try {
      answer = await postJson(
        doFetch,
        `${options.endpoint.http}${PAIRING_PATHS.poll}`,
        { grantId: grant.grantId, pollSecret: grant.pollSecret },
        options.signal,
      );
    } catch {
      if (options.signal?.aborted)
        return { ok: false, reason: "cancelled", message: "Pairing cancelled." };
      interval = Math.min(interval * 2, 60);
      continue;
    }
    if (answer.status === 429) {
      interval = Math.min(interval + 5, 60);
      continue;
    }
    if (answer.status < 200 || answer.status >= 300) {
      return {
        ok: false,
        reason: "refused",
        message: `The cloud refused the poll: ${errorText(answer.data)}`,
      };
    }
    const parsed = parseWith(pollResponse, answer.data);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: "invalid_response",
        message: "The cloud answered the poll in an unexpected shape.",
      };
    }
    const poll = parsed.value;
    switch (poll.status) {
      case "pending":
        continue;
      case "slow_down":
        interval = Math.max(interval + 5, poll.interval);
        continue;
      case "denied":
        return { ok: false, reason: "denied", message: "The pairing was denied on the web." };
      case "expired":
        return {
          ok: false,
          reason: "expired",
          message: "The pairing code expired before it was approved.",
        };
      case "approved": {
        const value: Credentials = {
          nodeId: poll.nodeId,
          accountId: poll.accountId,
          token: poll.token,
          cloud: options.endpoint.ws,
          pairedAt: new Date(now()).toISOString(),
        };
        await saveNodeKey(options.paths, key);
        await saveCredentials(options.paths, value);
        return { ok: true, credentials: value };
      }
    }
  }
  return {
    ok: false,
    reason: "expired",
    message: "The pairing code expired before it was approved.",
  };
}
