// Automatic licence renewal: a licence that carries a `refresh` URL (the SDK plan's) is renewed from there, so a paid
// renewal reaches the server without anyone installing a file. Core starts this only on a server that reads licence files
// (a server install, a checkout or npm; never a desktop, a Cloud home or a hosted workspace) and only when
// OMB_LICENSE_REFRESH is not `off` (server/enterprise.ts). With no `refresh` claim in force nothing is ever sent.
//
// What is sent, and when (enterprise/README.md "Automatic renewal"): the licence in force, as the body of one https POST to
// its own `refresh` URL; nothing else. About once a day; every 4 hours from 3 days before the licence expires until 14 days
// after (the window in which the issuer still answers); a failed request is retried sooner (15 minutes, doubling) but never
// more often than that, and never more than RENEWAL_MAX_PER_DAY requests in any 24 hours, restarts included.
//
// What comes back is checked as a file is: the same signature check, the same customer and subscription as the licence in
// force, issued after it. Only then is it written to license.key, through core, which re-reads it as it would a pasted file.
// A refusal or a failure never removes or shortens the licence in force; each change of outcome is logged once.
import { verifyLicenseKey, type LicenseClaims } from "./license.ts";
import { postLicence, renewalUrl, type RenewalFetchOptions, type RenewalReply } from "./renewal-fetch.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
export const RENEWAL_DAILY_MS = DAY_MS;
export const RENEWAL_NEAR_MS = 4 * HOUR_MS;
/** From this long before `expires` the server asks every RENEWAL_NEAR_MS. */
export const RENEWAL_NEAR_DAYS = 3;
/** Until this long after `expires`: the issuer refuses an older licence after that, so asking stops. */
export const RENEWAL_WINDOW_DAYS = 14;
export const RENEWAL_FIRST_RETRY_MS = 15 * 60_000;
export const RENEWAL_MAX_PER_DAY = 8;
/** While no licence in force carries `refresh`, or asking has stopped, the licence in force is looked at again this often (no request). */
export const RENEWAL_IDLE_MS = HOUR_MS;

export type RenewalResult = "renewed" | "current" | "refused" | "unreachable";
/** What core reads (enterprise.ts: the grace rule and /api/license) and what is kept in license.renewal between restarts. */
export interface RenewalStatus {
  lastAttemptAt: number | null;
  lastResult: RenewalResult | null;
  /** The last time the endpoint gave a well-formed answer (renewed, nothing newer, or refused). */
  lastAnsweredAt: number | null;
  /** When the current run of `unreachable` began; null after any answer. */
  failingSince: number | null;
  /** The refusal's reason, or why it was unreachable, for the operator. */
  detail: string | null;
  /** Requests in the last 24 hours, for the daily cap. */
  recent: number[];
  /** The licence (its `iat`, else its issue date and expiry) the issuer refused for good; nothing more is asked for it. */
  refusedFor: string | null;
  nextAt: number | null;
}

export interface RenewalOptions {
  /** The licence text in force, or null. */
  licence(): string | null;
  /** Core writes `key` to license.key and re-reads; true when it is then the licence in force. */
  accept(key: string): Promise<boolean>;
  loadState(): Promise<string | null>;
  saveState(text: string): Promise<void>;
  log(line: string): void;
  now?: () => number;
  random?: () => number;
  publicKeys?: readonly string[];
  fetchOptions?: RenewalFetchOptions;
  /** Tests: the request itself. */
  post?: (url: string, licence: string) => Promise<RenewalReply>;
}

const EMPTY: RenewalStatus = { lastAttemptAt: null, lastResult: null, lastAnsweredAt: null, failingSince: null, detail: null, recent: [], refusedFor: null, nextAt: null };
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

/** The status kept on disk, read tolerantly: anything unreadable starts afresh. */
export function readRenewalState(text: string | null): RenewalStatus {
  if (!text) return { ...EMPTY };
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const result = raw.lastResult;
    return {
      lastAttemptAt: num(raw.lastAttemptAt), lastAnsweredAt: num(raw.lastAnsweredAt), failingSince: num(raw.failingSince), nextAt: num(raw.nextAt),
      lastResult: result === "renewed" || result === "current" || result === "refused" || result === "unreachable" ? result : null,
      detail: typeof raw.detail === "string" ? raw.detail.slice(0, 300) : null,
      recent: Array.isArray(raw.recent) ? raw.recent.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-RENEWAL_MAX_PER_DAY) : [],
      refusedFor: typeof raw.refusedFor === "string" ? raw.refusedFor.slice(0, 100) : null,
    };
  } catch { return { ...EMPTY }; }
}

/** Which licence this is, for "refused for good": its `iat`, else its dates. Never the licence itself. */
const identity = (claims: LicenseClaims) => claims.iat !== undefined ? `iat:${claims.iat}` : `issued:${claims.issued}:${claims.expires}`;

/** The claims of a licence that verifies, whatever its expiry (expiry is core's question, not this one's). */
function claimsOf(key: string, publicKeys?: readonly string[]): LicenseClaims | null {
  try { return verifyLicenseKey(key, { ...(publicKeys ? { publicKeys } : {}), now: new Date(0) }); } catch { return null; }
}

/** Positive when `a` was issued after `b`: the issue date, then `iat` when both carry it (core's issuedOrder, without the expiry tie-break). */
const later = (a: LicenseClaims, b: LicenseClaims) => a.issued !== b.issued ? (a.issued > b.issued ? 1 : -1) : a.iat !== undefined && b.iat !== undefined && a.iat !== b.iat ? (a.iat > b.iat ? 1 : -1) : 0;

/** Why a licence that came back is not taken in place of the one in force, or null when it may be. */
export function renewalRefusal(next: LicenseClaims | null, current: LicenseClaims): string | null {
  if (!next) return "the licence it sent does not verify";
  if (next.customer !== current.customer) return "the licence it sent is for another customer";
  if (next.sub !== current.sub) return "the licence it sent is for another subscription";
  if (later(next, current) <= 0) return "the licence it sent was not issued after the one in force";
  return null;
}

/**
 * When the next request is due, after a request (or at start) at `now`, for a licence expiring at `expiresAt`, or null when
 * nothing is to be asked (asking stops RENEWAL_WINDOW_DAYS after expiry). `failures`: the current run of unreachable results.
 */
export function nextRenewalAt(input: { now: number; expiresAt: number | null; failures: number; recent: readonly number[]; random: number }): number | null {
  const { now, expiresAt, failures } = input;
  if (expiresAt !== null && now >= expiresAt + RENEWAL_WINDOW_DAYS * DAY_MS) return null;
  const near = expiresAt !== null && now >= expiresAt - RENEWAL_NEAR_DAYS * DAY_MS;
  const interval = near ? RENEWAL_NEAR_MS : RENEWAL_DAILY_MS;
  // A tenth either way, so servers renewed together do not ask together.
  const base = failures > 0 ? Math.min(interval, RENEWAL_FIRST_RETRY_MS * 2 ** Math.min(failures - 1, 10)) : interval;
  let next = now + Math.round(base * (0.9 + 0.2 * input.random));
  // Never into the near stage late: the first near request comes when it starts.
  if (!near && expiresAt !== null) next = Math.min(next, Math.max(now + RENEWAL_FIRST_RETRY_MS, expiresAt - RENEWAL_NEAR_DAYS * DAY_MS));
  // The daily cap: with RENEWAL_MAX_PER_DAY requests in the last 24 hours, wait until the oldest is a day old.
  const window = input.recent.filter((at) => at > now - DAY_MS).sort((a, b) => a - b);
  if (window.length >= RENEWAL_MAX_PER_DAY) next = Math.max(next, window[window.length - RENEWAL_MAX_PER_DAY]! + DAY_MS);
  return next;
}

export interface LicenseRenewal {
  status(): RenewalStatus;
  /** Ask now if a request is due (tests and the timer). */
  tick(): Promise<void>;
  stop(): void;
}

export function startLicenseRenewal(options: RenewalOptions): LicenseRenewal {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const post = options.post ?? ((url: string, licence: string) => postLicence(url, licence, options.fetchOptions));
  let state: RenewalStatus = { ...EMPTY };
  let loaded = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let failures = 0;
  let said: string | null = null;
  const say = (key: string, line: string) => { if (said !== key) { said = key; options.log(line); } };
  const save = () => options.saveState(JSON.stringify(state)).catch((error: unknown) => say(`save:${String(error)}`, `licence renewal: could not keep its state (${error instanceof Error ? error.message : String(error)})`));

  /** The licence in force, its claims and its usable refresh URL; null when there is nothing to ask for. */
  const inForce = () => {
    const key = options.licence();
    const claims = key ? claimsOf(key, options.publicKeys) : null;
    if (!key || !claims?.refresh || typeof renewalUrl(claims.refresh) === "string") return null;
    return { key, claims, url: claims.refresh, expiresAt: claims.expires === null ? null : Date.parse(claims.expires) };
  };

  const schedule = (at: number | null) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    const wait = Math.max(1_000, Math.min((at ?? now() + RENEWAL_IDLE_MS) - now(), RENEWAL_IDLE_MS));
    timer = setTimeout(() => { timer = null; void tick(); }, wait);
    timer.unref?.();
  };

  const ask = async (current: NonNullable<ReturnType<typeof inForce>>) => {
    const at = now();
    state.lastAttemptAt = at;
    state.recent = [...state.recent.filter((time) => time > at - DAY_MS), at].slice(-RENEWAL_MAX_PER_DAY);
    const reply = await post(current.url, current.key);
    let result: RenewalResult;
    let detail: string | null = null;
    if (reply.kind === "answered" && reply.answer.status === "newer") {
      const why = renewalRefusal(claimsOf(reply.answer.licence, options.publicKeys), current.claims);
      if (why) { result = "unreachable"; detail = why; }
      else {
        let taken = false;
        try { taken = await options.accept(reply.answer.licence); } catch (error) { detail = `the licence it sent could not be saved (${error instanceof Error ? error.message : String(error)})`; }
        if (taken) result = "renewed";
        else { result = "unreachable"; detail ??= "the licence it sent was not taken"; }
      }
    } else if (reply.kind === "answered") {
      result = reply.answer.status === "current" ? "current" : "refused";
      if (reply.answer.status === "refused") detail = reply.answer.reason;
    } else { result = "unreachable"; detail = reply.why; }
    state.lastResult = result;
    state.detail = detail === null ? null : detail.slice(0, 300);
    if (result === "unreachable") {
      failures++;
      state.failingSince ??= at;
    } else {
      failures = 0;
      state.failingSince = null;
      state.lastAnsweredAt = at;
    }
    // A refusal that won't change for this licence (anything but `blocked`, which a won dispute can lift): stop asking for it.
    state.refusedFor = result === "refused" && detail !== "blocked" ? identity(current.claims) : null;
    const host = new URL(current.url).host;
    if (result === "renewed") { said = null; options.log(`licence renewal: installed the renewed licence from ${host}`); }
    else if (result === "current") say("current", `licence renewal: ${host} has no newer licence yet`);
    else if (result === "refused") say(`refused:${detail}`, `licence renewal: ${host} will not renew this licence (${detail}); install a new licence file to keep the licensed features after it expires`);
    else say(`unreachable:${detail}`, `licence renewal: could not renew from ${host}: ${detail}; the licence in force keeps working, and the server tries again`);
  };

  const tick = (): Promise<void> => {
    if (running) return running;
    running = (async () => {
      if (stopped) return;
      if (!loaded) {
        state = readRenewalState(await options.loadState().catch(() => null));
        loaded = true;
      }
      const current = inForce();
      if (!current || state.refusedFor === identity(current.claims)) {
        state.nextAt = null;
        return schedule(null);
      }
      // Due at the time the last request set (kept across restarts), or at once when none is set.
      // A time more than two days ahead is a clock set back since, not a schedule: due now.
      if (state.nextAt !== null && now() < state.nextAt && state.nextAt - now() <= 2 * DAY_MS) return schedule(state.nextAt);
      const inWindow = nextRenewalAt({ now: now(), expiresAt: current.expiresAt, failures: 0, recent: [], random: 0 }) !== null;
      // Past the window: nothing is asked (the issuer would refuse); over the daily cap: wait (both without a request).
      if (inWindow && state.recent.filter((time) => time > now() - DAY_MS).length < RENEWAL_MAX_PER_DAY) await ask(current);
      const after = inForce();
      state.nextAt = after ? nextRenewalAt({ now: now(), expiresAt: after.expiresAt, failures, recent: state.recent, random: random() }) : null;
      await save();
      schedule(state.nextAt);
    })().finally(() => { running = null; });
    return running;
  };

  // The first look a few seconds after start (a request only if one is due: the state kept says when).
  timer = setTimeout(() => { timer = null; void tick(); }, 5_000);
  timer.unref?.();
  return {
    status: () => ({ ...state, recent: [...state.recent] }),
    tick,
    stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; },
  };
}
