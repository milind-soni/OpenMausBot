// Fetches one file a connected app staged on its provider's storage (server/app-file-save.ts decides which links), into a
// file of the server's own. Nothing about the link leaves this module: a failure is one of a fixed set of reasons, never
// an error's message or cause (undici puts the host and the URL there).
//
// Security: https only, on the standard port, with no sign-in in the link. Every name is resolved here and the
// connection goes to an address that was checked, by the same rule as a bot box's way out (bot-box/egress-gate.ts: the
// public internet only, never this machine, a private network, a link-local address or the cloud metadata service), so
// a name that resolves differently between a check and the connection (DNS rebinding) cannot reach anything else. A
// redirect is never followed. The size is counted as the bytes arrive, whatever the answer says its length is.
import { createHash } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { constants, promises as fsp } from "node:fs";
import type { LookupFunction } from "node:net";
import type { Agent } from "undici";

import type { ResolvedAddress } from "./browser/egress/gate.ts";
import { boxRefusal } from "./bot-box/egress-gate.ts";

/** `not-allowed`: the link itself is not one this module fetches (not https, a port, a sign-in); `refused`: the storage
 * answered with an error. */
export type StagedFetchFailure = "not-allowed" | "refused" | "too-large" | "too-slow" | "unreachable" | "not-public" | "redirected" | "aborted";
/** `sha256`: of the bytes saved, so a copy of the file is known wherever it goes (app-file-origins.ts). */
export type StagedFetchResult = { ok: true; bytes: number; contentType: string | null; sha256: string } | { ok: false; why: StagedFetchFailure };

type Resolve = (hostname: string, options: { all: true; family?: number }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
type Decide = (target: { host: string; port: number }, addresses: readonly ResolvedAddress[]) => Promise<string | null>;

const NOT_PUBLIC = "ENOTPUBLIC";

/** A lookup for undici's connector that answers only addresses on the public internet, and fails the connection when a
 * name gives any other. The addresses it answers are the ones connected to. */
export function publicOnlyLookup(resolve: Resolve = dnsLookup as unknown as Resolve, decide: Decide = boxRefusal): LookupFunction {
  return ((hostname: string, options: { all?: boolean; family?: number }, callback: (...args: unknown[]) => void) => {
    const refuse = () => callback(Object.assign(new Error("the storage address is not on the public internet"), { code: NOT_PUBLIC }), options.all ? [] : "", 0);
    resolve(hostname, { all: true, ...(options.family ? { family: options.family } : {}) }, (error, addresses) => {
      if (error) return callback(error, options.all ? [] : "", 0);
      if (!addresses?.length) return refuse();
      decide({ host: hostname, port: 443 }, addresses).then((refused) => {
        if (refused) return refuse();
        if (options.all) return callback(null, addresses);
        return callback(null, addresses[0]!.address, addresses[0]!.family);
      }, () => refuse());
    });
  }) as unknown as LookupFunction;
}

export interface StagedFetchOptions {
  /** The most bytes the file may have. */
  maxBytes: number;
  /** How long the whole fetch may take, from the request to the last byte. */
  timeoutMs: number;
  /** The caller's own cancel: the relay's caller went away, or the call's own time ran out. */
  signal?: AbortSignal;
  /** The origin of a connected-apps service run on this computer for development or tests (composio-files.ts allows
   * its links the same way): a link on exactly that origin is fetched as it is, plain http and loopback included. */
  loopbackOrigin?: string | null;
  /** Tests: the lookup's resolver and the address rule. */
  resolve?: Resolve;
  decide?: Decide;
}

const agents = new Map<string, Agent>();

async function agentFor(key: string, lookup: LookupFunction | null, timeoutMs: number): Promise<Agent> {
  const known = agents.get(key);
  if (known) return known;
  const { Agent: UndiciAgent } = (await import("undici")).default;
  const agent = new UndiciAgent({ ...(lookup ? { connect: { lookup } } : {}), headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  agents.set(key, agent);
  return agent;
}

function failureOf(error: unknown, signal: AbortSignal | undefined, timedOut: AbortSignal): StagedFetchFailure {
  if (signal?.aborted) return "aborted";
  if (timedOut.aborted) return "too-slow";
  let cause: unknown = error;
  for (let depth = 0; depth < 4 && cause && typeof cause === "object"; depth += 1) {
    const code = (cause as { code?: unknown }).code;
    if (code === NOT_PUBLIC) return "not-public";
    if (code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT") return "too-slow";
    cause = (cause as { cause?: unknown }).cause;
  }
  return "unreachable";
}

/** Fetches `url` into a new file at `target` (which must not exist). On any failure nothing is left at `target`. */
export async function fetchStagedFile(url: URL, target: string, options: StagedFetchOptions): Promise<StagedFetchResult> {
  const local = Boolean(options.loopbackOrigin) && url.origin === options.loopbackOrigin;
  if (!local && (url.protocol !== "https:" || url.port || url.username || url.password)) return { ok: false, why: "not-allowed" };
  if (options.signal?.aborted) return { ok: false, why: "aborted" };
  const timedOut = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timedOut]) : timedOut;
  const injected = Boolean(options.resolve || options.decide);
  const lookup = local ? null : publicOnlyLookup(options.resolve, options.decide);
  // A lookup with injected parts is the test's own; the shared agents keep the real one.
  const agent = injected && lookup
    ? await import("undici").then(({ default: undici }) => new undici.Agent({ connect: { lookup }, headersTimeout: options.timeoutMs, bodyTimeout: options.timeoutMs }))
    : await agentFor(local ? "loopback" : "public", lookup, options.timeoutMs);
  const { fetch: undiciFetch } = (await import("undici")).default;
  let file: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let opened = false, complete = false, written = 0;
  try {
    const response = await undiciFetch(url, { dispatcher: agent, redirect: "manual", signal, headers: { accept: "*/*" } });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, why: "redirected" };
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, why: "refused" };
    }
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await response.body.cancel().catch(() => undefined);
      return { ok: false, why: "too-large" };
    }
    file = await fsp.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    opened = true;
    const reader = response.body.getReader();
    const hash = createHash("sha256");
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        written += value.byteLength;
        if (written > options.maxBytes) return { ok: false, why: "too-large" };
        hash.update(value);
        await file.write(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    await file.close();
    file = undefined;
    complete = true;
    return { ok: true, bytes: written, contentType: response.headers.get("content-type"), sha256: hash.digest("hex") };
  } catch (error) {
    return { ok: false, why: failureOf(error, options.signal, timedOut) };
  } finally {
    await file?.close().catch(() => undefined);
    // Anything but a whole file is taken away: the caller only ever finds a complete one at `target`, or none.
    if (opened && !complete) await fsp.rm(target, { force: true }).catch(() => undefined);
    if (injected && lookup) await agent.close().catch(() => undefined);
  }
}
