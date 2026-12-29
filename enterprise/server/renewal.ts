// Automatic licence renewal: a licence that carries a `refresh` URL (the SDK plan's) is renewed from there, so a paid
// renewal reaches the server without anyone installing a file. Core starts this only on a server that reads licence files
// (a server install, a checkout or npm; never a desktop, a Cloud home or a hosted workspace) and only when
// OMB_LICENSE_REFRESH is not `off` (server/enterprise.ts). With no `refresh` claim in force nothing is ever sent.
//
// What is sent, and when (enterprise/README.md "Automatic renewal"): the licence in force, as the body of one https POST to
// its own `refresh` URL; nothing else. About once a day; every 4 hours from 3 days before the licence expires until 14 days
// after (the window in which the issuer still answers); a failed request is retried sooner (15 minutes, doubling) but never
// more often than that, and never more than RENEWAL_MAX_PER_DAY requests in any 24 hours while the state file can be saved.
//
// What comes back is checked as a file is: the same signature check, the same subscription as the licence in force, issued
// after it. Only then is it written to license.key, through core, which re-reads it as it would a pasted file. Nothing here
// removes the licence in force or makes it expire sooner; only an answer after its expiry (nothing newer, or `blocked`) lets
// core apply the licence's own shorter grace (server/license-renewal.ts). Each change of outcome is logged once, and nothing
// here can throw into the server: a failure of any kind is a failed request, retried later.
import { createHash } from "node:crypto";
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
  /** The last time the issuer gave an answer the grace rule may rely on: renewed, nothing newer, or `blocked`. Any other refusal,
   * a `pending`, or anything unrecognised is no answer. */
  lastAnsweredAt: number | null;
  /** What that answer was, kept while later requests fail: a blocked licence stays blocked through an outage. */
  lastAnswer: "renewed" | "current" | "refused" | null;
  /** When the last request that finished, answered or not, was made. */
  lastFinishedAt: number | null;
  /** How far this server's clock was ahead of the issuer's (its Date header) at that answer, in ms; null when unknown. */
  clockAheadMs: number | null;
  answeredFor: string | null;
  /** When the current run of `unreachable` began; null after any answer. */
  failingSince: number | null;
  /** The refusal's reason, or why it was unreachable, for the operator. */
  detail: string | null;
  /** Requests in the last 24 hours, for the daily cap. */
  recent: number[];
  nextAt: number | null;
}

export interface RenewalOptions {
  /** The licence text in force, or null. */
  licence(): string | null;
  /** Core writes `key` to license.key and re-reads; true when it is then the licence in force. `presented`: the licence the
   * request presented; core writes only while license.key still holds it, or is absent, or loses to it (license-renewal.ts). */
  accept(key: string, presented: string): Promise<boolean>;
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

const EMPTY: RenewalStatus = { lastAttemptAt: null, lastResult: null, lastAnsweredAt: null, lastAnswer: null, lastFinishedAt: null, clockAheadMs: null, answeredFor: null, failingSince: null, detail: null, recent: [], nextAt: null };
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

/** The status kept on disk, read tolerantly: anything unreadable starts afresh. */
export function readRenewalState(text: string | null): RenewalStatus {
  if (!text) return { ...EMPTY };
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const result = raw.lastResult, answer = raw.lastAnswer;
    return {
      answeredFor: typeof raw.answeredFor === "string" && /^[a-f0-9]{64}$/.test(raw.answeredFor) ? raw.answeredFor : null,
      lastAttemptAt: num(raw.lastAttemptAt), lastAnsweredAt: num(raw.lastAnsweredAt), lastFinishedAt: num(raw.lastFinishedAt), clockAheadMs: num(raw.clockAheadMs), failingSince: num(raw.failingSince), nextAt: num(raw.nextAt),
      lastResult: result === "renewed" || result === "current" || result === "refused" || result === "unreachable" ? result : null,
      lastAnswer: answer === "renewed" || answer === "current" || answer === "refused" ? answer : null,
      detail: typeof raw.detail === "string" ? raw.detail.slice(0, 300) : null,
      recent: Array.isArray(raw.recent) ? raw.recent.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-RENEWAL_MAX_PER_DAY) : [],
    };
  } catch { return { ...EMPTY }; }
}

/** The claims of a licence that verifies, whatever its expiry (expiry is core's question, not this one's). */
function claimsOf(key: string, publicKeys?: readonly string[]): LicenseClaims | null {
  try { return verifyLicenseKey(key, { ...(publicKeys ? { publicKeys } : {}), now: new Date(0) }); } catch { return null; }
}

/** Positive when `a` was issued after `b`: the issue date, then `iat` when both carry it (core's issuedOrder, without the expiry tie-break). */
const later = (a: LicenseClaims, b: LicenseClaims) => a.issued !== b.issued ? (a.issued > b.issued ? 1 : -1) : a.iat !== undefined && b.iat !== undefined && a.iat !== b.iat ? (a.iat > b.iat ? 1 : -1) : 0;

/**
 * Why a licence that came back is not taken in place of the one in force, or null when it may be. The signed subscription
 * decides: a licence for the same `sub`, issued later, is the same customer's renewal even if the company name on it was
 * corrected since (a name is not an identity; the subscription is, and only the issuer's key can sign one). A licence with no
 * `sub` must also name the same customer.
 */
export function renewalRefusal(next: LicenseClaims | null, current: LicenseClaims): string | null {
  if (!next) return "the licence it sent does not verify";
  if (current.sub) {
    if (next.sub !== current.sub) return "the licence it sent is for another subscription";
  } else if (next.sub !== undefined || next.customer !== current.customer) return "the licence it sent is for another customer";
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
  if (near) next = Math.min(next, now + interval);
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

  /** The request and what came of it. Its time and the daily count are saved before it is sent, so a server that dies during it
   * (it should not: the request never throws) cannot ask again at once after a restart. */
  const ask = async (current: NonNullable<ReturnType<typeof inForce>>) => {
    const at = now();
    state.lastAttemptAt = at;
    state.recent = [...state.recent.filter((time) => time > at - DAY_MS), at].slice(-RENEWAL_MAX_PER_DAY);
    state.nextAt = nextRenewalAt({ now: at, expiresAt: current.expiresAt, failures: failures + 1, recent: state.recent, random: random() });
    await save();
    const reply = await post(current.url, current.key);
    let result: RenewalResult;
    let detail: string | null = null;
    if (reply.kind === "answered" && reply.answer.status === "newer") {
      const why = renewalRefusal(claimsOf(reply.answer.licence, options.publicKeys), current.claims);
      if (why) { result = "unreachable"; detail = why; }
      else {
        let taken = false;
        try { taken = await options.accept(reply.answer.licence, current.key); } catch (error) { detail = `the licence it sent could not be saved (${error instanceof Error ? error.message : String(error)})`; }
        if (taken) result = "renewed";
        else { result = "unreachable"; detail ??= "the licence it sent was not taken"; }
      }
    } else if (reply.kind === "answered" && reply.answer.status === "current") result = "current";
    // Only an explicit `blocked` is a refusal. Any other (`unknown`, `too_old`, `not_sdk`, or one this build doesn't know) may be
    // the issuer's own fault, so it is no answer: keep asking, keep the long grace.
    else if (reply.kind === "answered" && reply.answer.status === "refused" && reply.answer.reason === "blocked") { result = "refused"; detail = "blocked"; }
    else if (reply.kind === "answered") { result = "unreachable"; detail = `the issuer answered "${reply.answer.status === "refused" ? reply.answer.reason : reply.answer.status}"`; }
    else { result = "unreachable"; detail = reply.why; }
    state.lastResult = result;
    state.lastFinishedAt = at;
    state.detail = detail === null ? null : detail.slice(0, 300);
    if (result === "unreachable") {
      failures++;
      state.failingSince ??= at;
    } else {
      failures = 0;
      state.failingSince = null;
      state.answeredFor = createHash("sha256").update("renewal:").update(current.key).digest("hex");
      state.lastAnsweredAt = at;
      state.lastAnswer = result;
      state.clockAheadMs = reply.kind === "answered" && reply.serverDate !== undefined ? at - reply.serverDate : null;
    }
    const host = new URL(current.url).host;
    if (result === "renewed") { said = null; options.log(`licence renewal: installed the renewed licence from ${host}`); }
    else if (result === "current") say("current", `licence renewal: ${host} has no newer licence yet`);
    else if (result === "refused") say("refused:blocked", `licence renewal: ${host} will not renew this licence (its payment was refunded or disputed, or the issuer stopped it); the licensed features stop when it expires`);
    else say(`unreachable:${detail}`, `licence renewal: could not renew from ${host}: ${detail}; the licence in force keeps working, and the server tries again`);
  };

  const tick = (): Promise<void> => {
    if (running) return running;
    running = (async () => {
      if (stopped) return;
      // Nothing in here may take the server down: whatever throws is logged once and counted as a failed request.
      try {
        if (!loaded) {
          state = readRenewalState(await options.loadState().catch(() => null));
          loaded = true;
        }
        const current = inForce();
        if (!current) {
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
      } catch (error) {
        try {
          failures++;
          state.lastResult = "unreachable";
          state.detail = `the renewal failed (${error instanceof Error ? error.message : String(error)})`.slice(0, 300);
          state.failingSince ??= now();
          say(`crash:${state.detail}`, `licence renewal: ${state.detail}; the licence in force keeps working, and the server tries again`);
          state.nextAt = now() + Math.min(RENEWAL_DAILY_MS, RENEWAL_FIRST_RETRY_MS * 2 ** Math.min(failures - 1, 10));
          await save();
        } catch { /* a clock or a log that throws too: still try again later */ } finally {
          try { schedule(state.nextAt); } catch { /* no timer: the next start asks again */ }
        }
      }
    })().catch(() => { /* never: the body catches */ }).finally(() => { running = null; });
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
