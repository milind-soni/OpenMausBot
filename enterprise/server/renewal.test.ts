import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { issueLicenseKey, type LicenseClaims } from "./license.ts";
import {
  nextRenewalAt, readRenewalState, renewalRefusal, RENEWAL_DAILY_MS, RENEWAL_FIRST_RETRY_MS, RENEWAL_MAX_PER_DAY, RENEWAL_NEAR_MS, startLicenseRenewal,
  type RenewalOptions,
} from "./renewal.ts";
import type { RenewalReply } from "./renewal-fetch.ts";
import { renewalStatusSchema } from "../../server/license-renewal.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const REFRESH = "https://cloud.example.test/api/cloud/licence/refresh";

/** A throwaway signing key, trusted by these tests only. */
function signer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  const x = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  const base = { v: 1, customer: "Example Ltd", features: ["whitelabel"], issued: "2027-01-01", expires: "2027-02-04", plan: "sdk-company", sub: "sub_1", server: "srv_1", iat: 1_000, tenants: 25, graceDays: 0 };
  /** Signed as given, without the issuer's checks: what a buggy issuer could sign. */
  const raw = (claims: Record<string, unknown>) => {
    const part = Buffer.from(JSON.stringify({ ...base, ...claims }), "utf8").toString("base64url");
    return `omb1.${part}.${sign(null, Buffer.from(part, "utf8"), privateKey).toString("base64url")}`;
  };
  return { x, raw, issue: (claims: Partial<LicenseClaims> = {}) => issueLicenseKey({ v: 1, customer: "Example Ltd", features: ["whitelabel"], issued: "2027-01-01", expires: "2027-02-04",
    plan: "sdk-company", sub: "sub_1", server: "srv_1", iat: 1_000, tenants: 25, graceDays: 0, refresh: REFRESH, ...claims }, jwk) };
}

afterEach(() => { vi.useRealTimers(); });

describe("when a request is due", () => {
  const expires = at("2027-02-04T00:00:00Z");
  it("asks about once a day, every 4 hours from 3 days before expiry to 14 days after, and not after that", () => {
    const far = at("2027-01-10T00:00:00Z");
    expect(nextRenewalAt({ now: far, expiresAt: expires, failures: 0, recent: [], random: 0.5 })).toBe(far + RENEWAL_DAILY_MS);
    // A tenth either way.
    expect(nextRenewalAt({ now: far, expiresAt: expires, failures: 0, recent: [], random: 0 })).toBe(far + 0.9 * RENEWAL_DAILY_MS);
    expect(nextRenewalAt({ now: far, expiresAt: expires, failures: 0, recent: [], random: 1 })).toBe(far + 1.1 * RENEWAL_DAILY_MS);
    // A day before the near stage: no later than its start.
    const before = expires - 3 * DAY - 12 * HOUR;
    expect(nextRenewalAt({ now: before, expiresAt: expires, failures: 0, recent: [], random: 0.5 })).toBe(expires - 3 * DAY);
    for (const now of [expires - 3 * DAY, expires - HOUR, expires + 5 * DAY, expires + 14 * DAY - HOUR]) {
      expect(nextRenewalAt({ now, expiresAt: expires, failures: 0, recent: [], random: 0.5 })).toBe(now + RENEWAL_NEAR_MS);
    }
    expect(nextRenewalAt({ now: expires + 14 * DAY, expiresAt: expires, failures: 0, recent: [], random: 0.5 })).toBeNull();
    // A perpetual licence: daily.
    expect(nextRenewalAt({ now: far, expiresAt: null, failures: 0, recent: [], random: 0.5 })).toBe(far + RENEWAL_DAILY_MS);
  });
  it("backs off after failures from 15 minutes, doubling, never beyond the stage's own interval", () => {
    const now = at("2027-01-10T00:00:00Z");
    const waits = [1, 2, 3, 4, 5, 6, 7, 8, 9, 20].map((failures) => nextRenewalAt({ now, expiresAt: expires, failures, recent: [], random: 0.5 })! - now);
    expect(waits).toEqual([RENEWAL_FIRST_RETRY_MS, 2 * RENEWAL_FIRST_RETRY_MS, 4 * RENEWAL_FIRST_RETRY_MS, 8 * RENEWAL_FIRST_RETRY_MS, 16 * RENEWAL_FIRST_RETRY_MS,
      32 * RENEWAL_FIRST_RETRY_MS, 64 * RENEWAL_FIRST_RETRY_MS, RENEWAL_DAILY_MS, RENEWAL_DAILY_MS, RENEWAL_DAILY_MS]);
    const near = expires - DAY;
    expect(nextRenewalAt({ now: near, expiresAt: expires, failures: 9, recent: [], random: 0.5 })! - near).toBe(RENEWAL_NEAR_MS);
  });
  it("never more than 8 requests in any 24 hours", () => {
    const now = at("2027-02-03T12:00:00Z");
    const recent = Array.from({ length: RENEWAL_MAX_PER_DAY }, (_, index) => now - 20 * HOUR + index * HOUR);
    expect(nextRenewalAt({ now, expiresAt: expires, failures: 1, recent, random: 0.5 })).toBe(recent[0]! + DAY);
    expect(nextRenewalAt({ now, expiresAt: expires, failures: 1, recent: recent.slice(1), random: 0.5 })).toBe(now + RENEWAL_FIRST_RETRY_MS);
  });
});

describe("what is taken", () => {
  it("only a licence for the same customer and subscription, issued after the one in force", () => {
    const current = { v: 1, customer: "A", features: [], issued: "2027-01-01", expires: "2027-02-04", sub: "sub_1", iat: 10 } as LicenseClaims;
    expect(renewalRefusal({ ...current, issued: "2027-02-01", iat: 20 }, current)).toBeNull();
    expect(renewalRefusal({ ...current, iat: 11 }, current)).toBeNull();
    expect(renewalRefusal(null, current)).toMatch(/does not verify/);
    expect(renewalRefusal({ ...current, iat: 20, customer: "B" }, current)).toMatch(/another customer/);
    expect(renewalRefusal({ ...current, iat: 20, sub: "sub_2" }, current)).toMatch(/another subscription/);
    expect(renewalRefusal({ ...current, iat: 20, sub: undefined }, current)).toMatch(/another subscription/);
    expect(renewalRefusal(current, current)).toMatch(/not issued after/);
    expect(renewalRefusal({ ...current, iat: 9 }, current)).toMatch(/not issued after/);
    expect(renewalRefusal({ ...current, issued: "2026-12-31", iat: 99 }, current)).toMatch(/not issued after/);
  });
});

/** A renewal over a fake clock, a fake endpoint and an in-memory licence.key and state file. */
function harness(options: { licence: string; x: string; replies?: (RenewalReply | ((licence: string) => RenewalReply))[]; accept?: (key: string) => boolean; state?: string | null; now: number }) {
  let clock = options.now;
  let inForce: string | null = options.licence;
  let kept: string | null = options.state ?? null;
  const sent: { url: string; licence: string; at: number }[] = [];
  const lines: string[] = [];
  const replies = [...(options.replies ?? [])];
  const accepted: string[] = [];
  const config: RenewalOptions = {
    licence: () => inForce,
    accept: async (key) => { accepted.push(key); const ok = options.accept ? options.accept(key) : true; if (ok) inForce = key; return ok; },
    loadState: async () => kept,
    saveState: async (text) => { kept = text; },
    log: (line) => lines.push(line),
    now: () => clock,
    random: () => 0.5,
    publicKeys: [options.x],
    post: async (url, licence) => {
      sent.push({ url, licence, at: clock });
      const next = replies.length > 1 ? replies.shift()! : replies[0] ?? { kind: "unreachable", why: "no reply set" };
      return typeof next === "function" ? next(licence) : next;
    },
  };
  const renewal = startLicenseRenewal(config);
  return { renewal, sent, lines, accepted, kept: () => kept, setNow: (now: number) => { clock = now; }, advance: (ms: number) => { clock += ms; }, setLicence: (key: string | null) => { inForce = key; }, config };
}

describe("a renewal", () => {
  it("fetches the renewed licence, checks it, and hands it to core; then asks daily again", async () => {
    vi.useFakeTimers();
    const sign = signer(), first = sign.issue(), renewed = sign.issue({ issued: "2027-02-01", expires: "2027-03-07", iat: 2_000 });
    const h = harness({ licence: first, x: sign.x, now: at("2027-02-01T12:00:00Z"), replies: [{ kind: "answered", answer: { status: "newer", licence: renewed } }, { kind: "answered", answer: { status: "current" } }] });
    await h.renewal.tick();
    expect(h.sent).toEqual([{ url: REFRESH, licence: first, at: at("2027-02-01T12:00:00Z") }]);
    expect(h.accepted).toEqual([renewed]);
    expect(h.renewal.status()).toMatchObject({ lastResult: "renewed", lastAnsweredAt: at("2027-02-01T12:00:00Z"), failingSince: null, nextAt: at("2027-02-02T12:00:00Z") });
    expect(h.lines).toEqual(["licence renewal: installed the renewed licence from cloud.example.test"]);
    // Not due: nothing sent.
    h.advance(HOUR);
    await h.renewal.tick();
    expect(h.sent).toHaveLength(1);
    h.setNow(at("2027-02-02T12:00:00Z"));
    await h.renewal.tick();
    expect(h.sent.map((item) => item.licence)).toEqual([first, renewed]);
    h.renewal.stop();
  });

  it("never takes a licence for another customer or subscription, an earlier one, a forged one, or one core did not take", async () => {
    vi.useFakeTimers();
    const sign = signer(), other = signer(), first = sign.issue({ iat: 2_000 });
    const bad = [sign.issue({ customer: "Someone Else", iat: 3_000 }), sign.issue({ sub: "sub_2", iat: 3_000 }), sign.issue({ iat: 1_500 }), first,
      other.issue({ iat: 3_000 }), `${sign.issue({ iat: 3_000 }).slice(0, -4)}AAAA`];
    for (const licence of bad) {
      const h = harness({ licence: first, x: sign.x, now: at("2027-02-01T12:00:00Z"), replies: [{ kind: "answered", answer: { status: "newer", licence } }] });
      await h.renewal.tick();
      expect(h.accepted).toEqual([]);
      expect(h.renewal.status()).toMatchObject({ lastResult: "unreachable", lastAnsweredAt: null, failingSince: at("2027-02-01T12:00:00Z") });
      h.renewal.stop();
    }
    const good = sign.issue({ issued: "2027-02-01", iat: 3_000 });
    const refusedByCore = harness({ licence: first, x: sign.x, now: at("2027-02-01T12:00:00Z"), replies: [{ kind: "answered", answer: { status: "newer", licence: good } }], accept: () => false });
    await refusedByCore.renewal.tick();
    expect(refusedByCore.accepted).toEqual([good]);
    expect(refusedByCore.renewal.status()).toMatchObject({ lastResult: "unreachable", detail: "the licence it sent was not taken" });
    refusedByCore.renewal.stop();
  });

  it("records a refusal as an answer; stops asking for a licence refused for good, keeps asking daily while it is blocked", async () => {
    vi.useFakeTimers();
    const sign = signer(), first = sign.issue();
    const gone = harness({ licence: first, x: sign.x, now: at("2027-01-10T12:00:00Z"), replies: [{ kind: "answered", answer: { status: "refused", reason: "unknown" } }] });
    await gone.renewal.tick();
    expect(gone.renewal.status()).toMatchObject({ lastResult: "refused", detail: "unknown", lastAnsweredAt: at("2027-01-10T12:00:00Z"), refusedFor: "iat:1000" });
    gone.setNow(at("2027-02-20T00:00:00Z"));
    await gone.renewal.tick();
    expect(gone.sent).toHaveLength(1);
    // A new licence installed by hand is asked about again.
    gone.setLicence(sign.issue({ issued: "2027-02-19", expires: "2027-03-25", iat: 1_100 }));
    await gone.renewal.tick();
    expect(gone.sent).toHaveLength(2);
    gone.renewal.stop();
    const blocked = harness({ licence: first, x: sign.x, now: at("2027-01-10T12:00:00Z"), replies: [{ kind: "answered", answer: { status: "refused", reason: "blocked" } }] });
    await blocked.renewal.tick();
    expect(blocked.renewal.status()).toMatchObject({ lastResult: "refused", detail: "blocked", refusedFor: null, nextAt: at("2027-01-11T12:00:00Z") });
    expect(blocked.lines).toEqual(["licence renewal: cloud.example.test will not renew this licence (blocked); install a new licence file to keep the licensed features after it expires"]);
    blocked.renewal.stop();
  });

  it("logs each change of outcome once, keeps failingSince across failures, and backs off", async () => {
    vi.useFakeTimers();
    const sign = signer(), first = sign.issue();
    const h = harness({ licence: first, x: sign.x, now: at("2027-01-10T12:00:00Z"), replies: [{ kind: "unreachable", why: "the connection failed (ECONNREFUSED)" }] });
    for (const wait of [0, RENEWAL_FIRST_RETRY_MS, 2 * RENEWAL_FIRST_RETRY_MS, 4 * RENEWAL_FIRST_RETRY_MS]) {
      h.advance(wait);
      await h.renewal.tick();
    }
    expect(h.sent).toHaveLength(4);
    expect(h.renewal.status()).toMatchObject({ lastResult: "unreachable", failingSince: at("2027-01-10T12:00:00Z"), lastAnsweredAt: null });
    expect(h.lines).toEqual(["licence renewal: could not renew from cloud.example.test: the connection failed (ECONNREFUSED); the licence in force keeps working, and the server tries again"]);
    h.renewal.stop();
  });

  it("reports a status core reads as it is (server/license-renewal.ts), a long reason included", async () => {
    vi.useFakeTimers();
    const sign = signer();
    const h = harness({ licence: sign.issue(), x: sign.x, now: at("2027-01-10T12:00:00Z"), replies: [{ kind: "unreachable", why: "x".repeat(5_000) }] });
    expect(renewalStatusSchema.safeParse(h.renewal.status()).success).toBe(true);
    await h.renewal.tick();
    const parsed = renewalStatusSchema.safeParse(h.renewal.status());
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ lastResult: "unreachable", failingSince: at("2027-01-10T12:00:00Z") });
    h.renewal.stop();
  });

  it("keeps its state across a restart: the daily cap, when it last heard back, and since when it has failed", async () => {
    vi.useFakeTimers();
    const sign = signer(), first = sign.issue();
    const start = at("2027-02-02T00:00:00Z");
    const h = harness({ licence: first, x: sign.x, now: start, replies: [{ kind: "unreachable", why: "down" }] });
    // Restart after every request: never more than 8 a day all the same.
    let state: string | null = null;
    let sent = 0;
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      const again = harness({ licence: first, x: sign.x, now: start + minute * 60_000, replies: [{ kind: "unreachable", why: "down" }], state });
      await again.renewal.tick();
      sent += again.sent.length;
      state = again.kept();
      again.renewal.stop();
    }
    expect(sent).toBeLessThanOrEqual(RENEWAL_MAX_PER_DAY);
    expect(readRenewalState(state)).toMatchObject({ failingSince: start, lastAnsweredAt: null });
    h.renewal.stop();
    // Junk on disk starts afresh.
    expect(readRenewalState("not json")).toMatchObject({ lastAttemptAt: null, recent: [] });
    expect(readRenewalState(JSON.stringify({ lastResult: "won", recent: ["x", 5], failingSince: "soon" }))).toMatchObject({ lastResult: null, recent: [5], failingSince: null });
  });

  it("sends nothing for a licence without `refresh`, with a refresh address that is not https, or past the window", async () => {
    vi.useFakeTimers();
    const sign = signer();
    for (const licence of [sign.issue({ refresh: undefined }), sign.issue({ refresh: undefined, graceDays: undefined, tenants: undefined, plan: "business-server", seats: 20 })]) {
      const h = harness({ licence, x: sign.x, now: at("2027-02-03T00:00:00Z") });
      await h.renewal.tick();
      expect(h.sent).toEqual([]);
      h.renewal.stop();
    }
    // A malformed `refresh` reads as absent (license.ts), so a signed http address, or one with a password, is never used.
    for (const refresh of ["http://cloud.example.test/x", "https://user:pw@cloud.example.test/x", "https://10.0.0.1/x#y"]) {
      const h = harness({ licence: sign.raw({ refresh }), x: sign.x, now: at("2027-02-03T00:00:00Z") });
      await h.renewal.tick();
      expect(h.sent, refresh).toEqual([]);
      h.renewal.stop();
    }
    const late = harness({ licence: sign.issue(), x: sign.x, now: at("2027-02-18T00:00:00Z") });
    await late.renewal.tick();
    expect(late.sent).toEqual([]);
    late.renewal.stop();
  });
});
