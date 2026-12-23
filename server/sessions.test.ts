import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as atomic from "./atomic.ts";

import {
  EXCHANGE_REPLAY_MS,
  formatPairingCode,
  generatePairingCode,
  generatePairingCredential,
  isPairingCredential,
  LOCKOUT,
  PAIRING_LOCKOUT,
  normalizePairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_MAX_TTL_MS,
  PAIRING_CODE_TTL_MS,
  SESSION_TTL_MS,
  SessionRegistry,
  STREAM_TICKET_TTL_MS,
  SESSION_MAX_AGE_MS,
  cookieMaxAgeSeconds,
  daysMs,
  ENDED_KEEP_MS,
  ENDED_MAX,
} from "./sessions.ts";
import { pairingRequest } from "./pairing-request.ts";
import { userError } from "./user-errors.ts";

let dir: string;
let clock: number;
let registry: SessionRegistry;
const file = () => join(dir, "sessions.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-sessions-"));
  clock = 1_700_000_000_000;
  registry = new SessionRegistry({ file: file(), now: () => clock });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

describe("the native-app encoding of a pairing window", () => {
  it("redeems the same window as the typed code, and consumes it", () => {
    const { code, credential } = registry.openPairing({ label: "Pixel" });
    // The Android companion's parser demands the 9-character prefix plus exactly 43 base64url characters (Connection.kt).
    expect(credential.startsWith("omb_pair_")).toBe(true);
    expect(credential.length).toBe(52);
    expect(credential.slice("omb_pair_".length)).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const paired = registry.exchange({ code: credential, label: "Pixel", source: "10.0.0.9" });
    expect(paired.ok).toBe(true);
    expect(registry.exchange({ code, label: "again", source: "10.0.0.9" }).ok).toBe(false);
    expect(registry.openPairings()).toEqual([]);
  });

  it("never normalizes a credential", () => {
    // A credential containing every symbol normalizePairingCode folds (0, 1, _ and -): it must be hashed exactly as presented.
    const trap = "omb_pair_0123456789-_abcdefghijklmnopqrstuvwxyzABCDE";
    expect(trap.length).toBe(52);
    expect(normalizePairingCode(trap)).not.toBe(trap);
    expect(isPairingCredential(trap)).toBe(true);

    const { credential } = registry.openPairing();
    expect(registry.exchange({ code: trap, label: "", source: "attacker" }).ok).toBe(false);
    expect(registry.exchange({ code: credential, label: "", source: "friend" }).ok).toBe(true);
  });

  it("keeps two live windows apart", () => {
    const first = registry.openPairing({ label: "one" });
    const second = registry.openPairing({ label: "two" });
    const paired = registry.exchange({ code: second.credential, label: "", source: "10.0.0.4" });
    if (!paired.ok) throw new Error(paired.error);
    expect(paired.session.label).toBe("two");
    expect(registry.exchange({ code: first.code, label: "", source: "10.0.0.4" }).ok).toBe(true);
  });

  it("expires with its window and is counted by the same lockout", () => {
    const { credential } = registry.openPairing();
    clock += PAIRING_CODE_TTL_MS + 1;
    expect(registry.exchange({ code: credential, label: "", source: "b" }).ok).toBe(false);

    for (let attempt = 0; attempt < PAIRING_LOCKOUT.failures; attempt += 1) {
      registry.exchange({ code: generatePairingCredential(), label: "", source: "attacker" });
    }
    const locked = registry.exchange({ code: registry.openPairing().credential, label: "", source: "attacker" });
    expect(locked.ok).toBe(false);
    if (locked.ok) throw new Error("expected a lockout");
    expect(locked.status).toBe(429);
  });

  it("mints a fresh credential for every window", () => {
    const seen = new Set([...Array(20)].map(() => registry.openPairing().credential));
    expect(seen.size).toBe(20);
  });
});

describe("a sign-in issued for a few minutes", () => {
  it("ends when its minutes are up, however often it is used, and says so on disk", () => {
    const issued = registry.issue({ label: "Pairing Box", scopes: ["admin", "client"], userId: "bot-link-invite:box", expiresInMs: 10 * 60_000 });
    const token = issued.token;
    expect(issued.session.expiresAt).toBe(clock + 10 * 60_000);
    clock += 9 * 60_000;
    expect(registry.authenticate(token)?.id).toBe(issued.session.id);
    expect(registry.renew(issued.session.id)).toBe(false);
    expect(JSON.parse(readFileSync(file(), "utf8")).sessions.find((one: { id: string }) => one.id === issued.session.id)).toMatchObject({ fixedTerm: true, expiresAt: issued.session.expiresAt });
    clock += 60_001;
    expect(registry.authenticate(token)).toBeNull();
  });
});

describe("a browser sign-in window (an OMB Cloud page's \"Use in your browser\")", () => {
  it("is redeemed only by a browser sign-in, only by its credential, and only once", () => {
    const { code, credential } = registry.openPairing({ scopes: ["admin", "client"], label: "Web browser", browser: true });
    expect(registry.exchange({ code: credential, label: "", source: "10.0.0.5" }).ok).toBe(false);
    expect(registry.exchange({ code, label: "", source: "10.0.0.5", browser: true }).ok).toBe(false);
    expect(registry.openPairings()).toHaveLength(1);
    const signedIn = registry.exchange({ code: credential, label: "Safari on iPad", source: "10.0.0.5", browser: true });
    expect(signedIn).toMatchObject({ ok: true, session: { label: "Safari on iPad", scopes: ["admin", "client"] } });
    expect(registry.exchange({ code: credential, label: "", source: "10.0.0.6", browser: true }).ok).toBe(false);
    expect(registry.exchange({ code: credential, label: "", source: "10.0.0.6" }).ok).toBe(false);
  });

  it("never redeems an ordinary window, and expires with its own term", () => {
    const ordinary = registry.openPairing({ label: "Pixel" });
    expect(registry.exchange({ code: ordinary.credential, label: "", source: "10.0.0.7", browser: true }).ok).toBe(false);
    expect(registry.exchange({ code: ordinary.code, label: "", source: "10.0.0.7", browser: true }).ok).toBe(false);
    expect(registry.exchange({ code: ordinary.credential, label: "", source: "10.0.0.7" }).ok).toBe(true);
    const { credential } = registry.openPairing({ ttlMs: 120_000, browser: true });
    clock += 120_000;
    expect(registry.exchange({ code: credential, label: "", source: "10.0.0.7", browser: true }).ok).toBe(false);
  });

  it("answers a lost-response retry only as the same kind of sign-in", () => {
    const { credential } = registry.openPairing({ browser: true });
    const first = registry.exchange({ code: credential, label: "", source: "10.0.0.8", attemptId: "attempt-browser-1", browser: true });
    expect(first.ok).toBe(true);
    expect(registry.exchange({ code: credential, label: "", source: "10.0.0.8", attemptId: "attempt-browser-1", browser: true })).toEqual(first);
    expect(registry.exchange({ code: credential, label: "", source: "10.0.0.8", attemptId: "attempt-browser-1" }).ok).toBe(false);
  });

  it("names its owner before anything is redeemed, and gives its session that owner and the cookie alone", () => {
    const { credential } = registry.openPairing({ browser: true, owner: "ada@example.test", ttlMs: 120_000 });
    expect(registry.previewBrowserSignIn(credential)).toEqual({ owner: "ada@example.test", expiresAt: clock + 120_000 });
    expect(registry.previewBrowserSignIn(credential)).toEqual({ owner: "ada@example.test", expiresAt: clock + 120_000 });
    const ordinary = registry.openPairing({ owner: "ignored@example.test" });
    expect(registry.previewBrowserSignIn(ordinary.credential)).toBeNull();
    expect(registry.previewBrowserSignIn(ordinary.code)).toBeNull();
    const signedIn = registry.exchange({ code: credential, label: "", source: "10.0.0.9", browser: true });
    if (!signedIn.ok) throw new Error(signedIn.error);
    expect(signedIn.session.owner).toBe("ada@example.test");
    expect(registry.authenticate(signedIn.token)).toMatchObject({ cookieOnly: true, owner: "ada@example.test" });
    expect(registry.previewBrowserSignIn(credential)).toBeNull();
    const app = registry.exchange({ code: ordinary.code, label: "", source: "10.0.0.9" });
    if (!app.ok) throw new Error(app.error);
    expect(registry.authenticate(app.token)).not.toHaveProperty("cookieOnly");
    expect(app.session).not.toHaveProperty("owner");
    const reloaded = new SessionRegistry({ file: file(), now: () => clock });
    expect(reloaded.authenticate(signedIn.token)).toMatchObject({ cookieOnly: true, owner: "ada@example.test" });
  });

  it("is looked at without counting toward the lockout", () => {
    for (let attempt = 0; attempt < LOCKOUT.failures * 2; attempt += 1) registry.previewBrowserSignIn(generatePairingCredential());
    expect(registry.failureSources()).toEqual([]);
  });
});

function pair(label = "MacBook", source = "10.0.0.2") {
  const { code } = registry.openPairing();
  const result = registry.exchange({ code, label, source });
  if (!result.ok) throw new Error(result.error);
  return result;
}

describe("pairing codes", () => {
  it("are 12 unambiguous symbols and survive human retyping", () => {
    for (let i = 0; i < 50; i++) {
      const code = generatePairingCode();
      expect(code).toHaveLength(12);
      for (const ch of code) expect(PAIRING_CODE_ALPHABET).toContain(ch);
    }
    expect(formatPairingCode("ABCDEFGHJKLM")).toBe("ABCD-EFGH-JKLM");
    expect(normalizePairingCode(" abcd-efgh jklm ")).toBe("ABCDEFGHJKLM");
    expect(normalizePairingCode("0O1I")).toBe("OOII");
  });

  it("exchange once, then never again, and expire after ten minutes", () => {
    const { code } = registry.openPairing({ label: "phone" });
    const first = registry.exchange({ code: formatPairingCode(code).toLowerCase(), label: "", source: "a" });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.session.label).toBe("phone");
    const again = registry.exchange({ code, label: "x", source: "a" });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toMatch(/wrong or has expired/);
    expect(again).toMatchObject({ status: 401, code: "pairing_code_wrong", errorKey: "serverError.pair.codeWrong" });
    const { code: stale } = registry.openPairing();
    clock += PAIRING_CODE_TTL_MS + 1;
    expect(registry.exchange({ code: stale, label: "x", source: "b" }).ok).toBe(false);
    expect(registry.openPairings()).toEqual([]);
  });

  it("stay open as long as asked, up to a day, and still work once", () => {
    const { code, expiresAt } = registry.openPairing({ label: "server", ttlMs: PAIRING_CODE_MAX_TTL_MS });
    expect(expiresAt).toBe(clock + 24 * 3_600_000);
    clock += 23 * 3_600_000;
    expect(registry.exchange({ code, label: "", source: "a" }).ok).toBe(true);
    expect(registry.exchange({ code, label: "", source: "a" }).ok).toBe(false);
    const { code: late } = registry.openPairing({ ttlMs: PAIRING_CODE_MAX_TTL_MS });
    clock += PAIRING_CODE_MAX_TTL_MS + 1;
    expect(registry.exchange({ code: late, label: "", source: "b" }).ok).toBe(false);
  });

  it("takes a code's term and a token's from the request, and refuses either out of bounds", () => {
    expect(pairingRequest({ label: "CI", scopes: ["client", "root"], ttlMs: 86_400_000 })).toEqual({ label: "CI", scopes: ["client"], ttlMs: 86_400_000 });
    expect(pairingRequest({ tokenTtlMs: SESSION_MAX_AGE_MS })).toEqual({ tokenTtlMs: SESSION_MAX_AGE_MS });
    expect(pairingRequest(null)).toEqual({});
    for (const ttlMs of [86_400_001, 59_999, 1.5e6 + 0.5, "24h"]) expect(pairingRequest({ ttlMs }), String(ttlMs)).toMatchObject({ error: expect.stringContaining("24 hours") });
    expect(pairingRequest({ tokenTtlMs: SESSION_MAX_AGE_MS + 1 })).toMatchObject({ error: expect.stringContaining("OMB_SESSION_MAX_DAYS") });
  });

  it("locks a source out after repeated failures, and forgets on success", () => {
    for (let i = 0; i < PAIRING_LOCKOUT.failures; i++) {
      expect(registry.exchange({ code: "AAAAAAAAAAAA", label: "", source: "attacker" }).ok).toBe(false);
    }
    const { code } = registry.openPairing();
    const locked = registry.exchange({ code, label: "", source: "attacker" });
    expect(locked.ok).toBe(false);
    if (!locked.ok) {
      expect(locked.status).toBe(429);
      expect(locked.error).toMatch(/^Too many wrong codes\. Try again at \d{2}:\d{2} UTC\.$/);
      expect(locked).toMatchObject({ code: "pairing_too_many", errorKey: "serverError.pair.tooMany", errorParams: { seconds: 300, until: clock + 300_000 } });
    }
    expect(registry.exchange({ code, label: "", source: "friend" }).ok).toBe(true);
    clock += PAIRING_LOCKOUT.lockMs + 1;
    const { code: fresh } = registry.openPairing();
    expect(registry.exchange({ code: fresh, label: "", source: "attacker" }).ok).toBe(true);
  });

  it("five wrong codes in five minutes lock that address for five minutes; a code lives ten minutes", () => {
    expect(PAIRING_LOCKOUT).toEqual({ failures: 5, windowMs: 300_000, lockMs: 300_000 });
    expect(PAIRING_CODE_TTL_MS).toBe(600_000);
    for (let i = 0; i < 4; i++) registry.exchange({ code: "AAAAAAAAAAAA", label: "", source: "slow" });
    clock += 299_000;
    const fifth = registry.exchange({ code: "AAAAAAAAAAAA", label: "", source: "slow" });
    expect(fifth.ok === false && fifth.status).toBe(401);
    const { code } = registry.openPairing();
    const locked = registry.exchange({ code, label: "", source: "slow" });
    expect(locked.ok === false && locked.status).toBe(429);
  });

  it("never locks out the address a proxy that names no client gives everyone; wrong codes from it burn the open codes", () => {
    const owners = registry.openPairing();
    for (let i = 0; i < PAIRING_LOCKOUT.failures; i++) {
      expect(registry.exchange({ code: "AAAAAAAAAAAA", label: "", source: "127.0.0.1" })).toMatchObject({ ok: false, status: 401 });
    }
    expect(registry.exchange({ code: owners.code, label: "", source: "127.0.0.1" })).toMatchObject({ ok: false, status: 401 });
    const fresh = registry.openPairing();
    expect(registry.exchange({ code: fresh.code, label: "", source: "127.0.0.1" }).ok).toBe(true);
    for (const source of ["::1", "::ffff:127.0.0.1", "unknown"]) {
      for (let i = 0; i < PAIRING_LOCKOUT.failures + 1; i++) registry.exchange({ code: "AAAAAAAAAAAA", label: "", source });
      expect(registry.exchange({ code: registry.openPairing().code, label: "", source }).ok, source).toBe(true);
    }
  });

  it("an email sign-in or a bad signature keeps its own, looser count", () => {
    for (let i = 0; i < PAIRING_LOCKOUT.failures; i++) registry.noteFailure("mail");
    expect(registry.attemptAllowed("mail")).toEqual({ ok: true });
    for (let i = PAIRING_LOCKOUT.failures; i < LOCKOUT.failures; i++) registry.noteFailure("mail");
    expect(registry.attemptAllowed("mail").ok).toBe(false);
    expect(registry.exchange({ code: registry.openPairing().code, label: "", source: "mail" }).ok).toBe(true);
  });

  it("explains a code of the wrong kind and does not count it as a guess", () => {
    for (const [input, key, code] of [["1234 5678", "serverError.pair.emailCode", "pairing_email_code"], ["123456", "serverError.pair.oldCodeDevices", "pairing_old_code"], [`omb_sess_${"a".repeat(43)}`, "serverError.pair.scriptKey", "pairing_script_key"]] as const) {
      for (let i = 0; i < PAIRING_LOCKOUT.failures + 1; i++) {
        const refused = registry.exchange({ code: input, label: "", source: "mixed-up" });
        expect(refused).toMatchObject({ ok: false, status: 400, code, errorKey: key });
      }
    }
    expect(registry.failureSources()).not.toContain("mixed-up");
  });

  it("takes the code or the credential out of a pasted link", () => {
    const a = registry.openPairing();
    expect(registry.exchange({ code: `https://maus.example.com/pair#code=${formatPairingCode(a.code)}`, label: "", source: "s" }).ok).toBe(true);
    const b = registry.openPairing();
    expect(registry.exchange({ code: `openmausbot://pair?address=https%3A%2F%2Fmaus.example.com&token=${b.credential}`, label: "", source: "s" }).ok).toBe(true);
  });

  it("answers a lost-response retry with the same session for a minute, keyed on the client's attempt id", () => {
    const { code } = registry.openPairing();
    const first = registry.exchange({ code, label: "phone", source: "a", attemptId: "attempt-0001-abcd" });
    expect(first.ok).toBe(true);
    expect(registry.exchange({ code, label: "phone", source: "b", attemptId: "attempt-0001-abcd" })).toEqual(first);
    expect(registry.list()).toHaveLength(1);
    expect(registry.exchange({ code, label: "x", source: "a", attemptId: "attempt-0002-efgh" }).ok).toBe(false);
    expect(registry.exchange({ code, label: "x", source: "a" }).ok).toBe(false);
    const { code: c2 } = registry.openPairing();
    expect(registry.exchange({ code: c2, label: "p", source: "a", attemptId: "no" }).ok).toBe(true);
    expect(registry.exchange({ code: c2, label: "p", source: "a", attemptId: "no" }).ok).toBe(false);
    clock += EXCHANGE_REPLAY_MS + 1;
    expect(registry.exchange({ code, label: "phone", source: "a", attemptId: "attempt-0001-abcd" }).ok).toBe(false);
  });

  it("forgets a source's failures once its window and lock have passed", () => {
    registry.exchange({ code: "AAAAAAAAAAAA", label: "", source: "flaky" });
    expect(registry.failureSources()).toContain("flaky");
    clock += PAIRING_LOCKOUT.windowMs + 1;
    registry.openPairing();
    expect(registry.failureSources()).not.toContain("flaky");
  });

  it("names the device from the client, else the code's label, else the user agent", () => {
    const a = registry.openPairing({ label: "Milind's MacBook" });
    const named = registry.exchange({ code: a.code, label: "", source: "s1", fallbackLabel: "Safari on Mac" });
    if (!named.ok) throw new Error(named.error);
    expect(named.session.label).toBe("Milind's MacBook");
    const b = registry.openPairing();
    const ua = registry.exchange({ code: b.code, label: "  ", source: "s2", fallbackLabel: "Safari on Mac" });
    if (!ua.ok) throw new Error(ua.error);
    expect(ua.session.label).toBe("Safari on Mac");
    const c = registry.openPairing({ label: "ignored" });
    const explicit = registry.exchange({ code: c.code, label: "Kitchen iPad", source: "s3", fallbackLabel: "Safari on iPad" });
    if (!explicit.ok) throw new Error(explicit.error);
    expect(explicit.session.label).toBe("Kitchen iPad");
  });

  it("records deviceKind from platform and user agent at exchange", () => {
    const android = registry.openPairing();
    const phone = registry.exchange({ code: android.code, label: "22081212UG", source: "s-phone", platform: "android" });
    if (!phone.ok) throw new Error(phone.error);
    expect(phone.session.deviceKind).toBe("phone");
    const desktop = registry.openPairing();
    const pc = registry.exchange({ code: desktop.code, label: "Office-PC", source: "s-pc", platform: "win32" });
    if (!pc.ok) throw new Error(pc.error);
    expect(pc.session.deviceKind).toBe("laptop");
    const browser = registry.openPairing({ browser: true });
    const ipad = registry.exchange({
      code: browser.credential,
      label: "",
      source: "s-browser",
      browser: true,
      userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)",
      fallbackLabel: "Safari on iPad",
    });
    if (!ipad.ok) throw new Error(ipad.error);
    expect(ipad.session.deviceKind).toBe("phone");
  });

  it("keeps every session when a saved device kind is one this version doesn't know", () => {
    const { code } = registry.openPairing();
    const paired = registry.exchange({ code, label: "Tab", source: "s-tab", platform: "android" });
    if (!paired.ok) throw new Error(paired.error);
    const saved = JSON.parse(readFileSync(file(), "utf8")) as { sessions: Array<Record<string, unknown>> };
    saved.sessions[0]!.deviceKind = "tablet";
    writeFileSync(file(), JSON.stringify(saved));
    const reloaded = new SessionRegistry({ file: file(), now: () => clock });
    expect(reloaded.authenticate(paired.token)).toBeTruthy();
    expect(reloaded.list()[0]).not.toHaveProperty("deviceKind");
  });

  it("drops control and bidirectional-formatting characters from a device's name", () => {
    const { code } = registry.openPairing();
    const named = registry.exchange({ code, label: "Safari\u202E on iPad\n\u0007\u2066", source: "s4" });
    if (!named.ok) throw new Error(named.error);
    expect(named.session.label).toBe("Safari on iPad");
    const blank = registry.exchange({ code: registry.openPairing().code, label: "\u202E\u0000", source: "s5", fallbackLabel: "Chrome\u200F on Mac" });
    if (!blank.ok) throw new Error(blank.error);
    expect(blank.session.label).toBe("Chrome on Mac");
    expect(registry.issue({ label: "Ada\u202Es phone\r", scopes: ["client"] }).session.label).toBe("Adas phone");
  });

  it("carries scopes from the code into the session, deduplicated", () => {
    const { code } = registry.openPairing({ scopes: ["client", "client"] });
    const result = registry.exchange({ code, label: "viewer", source: "s" });
    if (!result.ok) throw new Error(result.error);
    expect(result.session.scopes).toEqual(["client"]);
    expect(pair().session.scopes).toEqual(["admin", "client"]);
  });
});

describe("sessions", () => {
  it("delegates membership only for internally marked portal grants, never ordinary email or a userId prefix", () => {
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => null, portalMembership: true });
    const portal = registry.issuePortal({ email: "person@example.test", grant: "g".repeat(43), scopes: ["client"] });
    const injected = { label: "ordinary", email: "person@example.test", userId: `portal:${"g".repeat(43)}`, scopes: ["client" as const], membershipAuthority: "portal" };
    const ordinary = registry.issue(injected);
    const paired = pair();
    expect(registry.authenticate(portal.token)?.membershipAuthority).toBe("portal");
    expect(portal.session).not.toHaveProperty("membershipAuthority");
    expect(registry.authenticate(ordinary.token)).toBeNull();
    expect(registry.authenticate(paired.token)?.membershipAuthority).toBeUndefined();
    expect(registry.authenticate(paired.token)?.id).toBe(paired.session.id);
    registry.close();
    const reloaded = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => null, portalMembership: true });
    expect(reloaded.authenticate(portal.token)?.id).toBe(portal.session.id);
    reloaded.close();
    const localAgain = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => null });
    expect(localAgain.authenticate(portal.token)).toBeNull();
    expect(localAgain.authenticate(paired.token)?.id).toBe(paired.session.id);
  });

  it("keeps portal grants locally narrowed by default and validates stored authority markers", () => {
    const portal = registry.issuePortal({ email: "person@example.test", grant: "g".repeat(43), scopes: ["client"] });
    expect(registry.authenticate(portal.token)).toBeNull();
    registry = new SessionRegistry({ file: file(), now: () => clock, portalMembership: true });
    const next = registry.issuePortal({ email: "person@example.test", grant: "h".repeat(43), scopes: ["client"] });
    const saved = JSON.parse(readFileSync(file(), "utf8"));
    saved.sessions[0].membershipAuthority = { untrusted: true };
    writeFileSync(file(), JSON.stringify(saved));
    const loaded = new SessionRegistry({ file: file(), now: () => clock, portalMembership: true });
    expect(loaded.authenticate(next.token)).toBeNull();
    expect(() => registry.issuePortal({ email: "person@example.test", grant: "bad", scopes: ["client"] })).toThrow("verified portal identity");
  });

  it("revokes every over-scoped email device and its tickets on demotion, but not paired devices", () => {
    let scopes: Array<"admin" | "client"> | null = ["admin", "client"];
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => scopes });
    const paired = pair();
    const first = registry.issue({ label: "browser", email: "person@example.test", scopes: ["admin", "client"] });
    const second = registry.issue({ label: "phone", email: "person@example.test", scopes: ["admin", "client"] });
    const member = registry.issue({ label: "member", email: "person@example.test", scopes: ["client"] });
    const tickets = [first, second].map(({ session }) => registry.issueStreamTicket(session.id).ticket);
    const revoked: string[] = [];
    registry.onSessionRevoked((id) => revoked.push(id));
    scopes = ["client"];
    expect(registry.authenticate(first.token)).toBeNull();
    expect(registry.isLive(second.session.id)).toBe(false);
    expect(tickets.map((ticket) => registry.redeemStreamTicket(ticket))).toEqual([null, null]);
    expect(revoked).toEqual([first.session.id, second.session.id]);
    expect(registry.authenticate(paired.token)?.scopes).toEqual(["admin", "client"]);
    expect(registry.authenticate(member.token)?.scopes).toEqual(["client"]);
    scopes = ["admin", "client"];
    expect(registry.authenticate(member.token)?.scopes).toEqual(["client"]);
    expect(registry.authenticate(first.token)).toBeNull();
    scopes = null;
    expect(registry.renew(member.session.id)).toBe(false);
    expect(registry.list().map((session) => session.id)).toEqual([paired.session.id]);
    const loaded = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["admin", "client"] });
    expect(loaded.authenticate(first.token)).toBeNull();
  });

  it.each([undefined, () => { throw new Error("membership unavailable"); }])("fails closed when email membership cannot be checked (%s)", (emailScopes) => {
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes });
    const paired = pair();
    const email = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    expect(registry.authenticate(email.token)).toBeNull();
    expect(registry.authenticate(paired.token)?.id).toBe(paired.session.id);
  });

  it("rechecks membership when a stream ticket is the first use after removal", () => {
    let allowed = true;
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => allowed ? ["client"] : null });
    const email = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    const { ticket } = registry.issueStreamTicket(email.session.id);
    allowed = false;
    expect(registry.redeemStreamTicket(ticket)).toBeNull();
    expect(registry.isLive(email.session.id)).toBe(false);
  });

  it("with recheckMs, reads membership at most that often, at once after membershipChanged(): a removal still ends access promptly", () => {
    let allowed = true;
    const resolve = vi.fn((_email: string) => allowed ? ["client" as const] : null);
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: resolve, recheckMs: 2_000 });
    const email = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    resolve.mockClear();
    for (let i = 0; i < 1_000; i++) expect(registry.isLive(email.session.id)).toBe(true);
    expect(resolve.mock.calls.length).toBeLessThanOrEqual(1);
    allowed = false;
    registry.membershipChanged();
    expect(registry.isLive(email.session.id)).toBe(false);
    expect(registry.authenticate(email.token)).toBeNull();
  });

  it("with recheckMs, a sign-in list edited outside the app ends access within that time", () => {
    let allowed = true;
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => allowed ? ["client"] : null, recheckMs: 2_000 });
    const email = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    registry.recheckMembership();
    allowed = false;
    clock += 1_999;
    expect(registry.isLive(email.session.id)).toBe(true);
    clock += 1;
    expect(registry.isLive(email.session.id)).toBe(false);
  });

  it("builds one membership resolver per pass and skips snapshots with no eligible account sessions", () => {
    const resolve = vi.fn((_email: string) => ["client" as const]);
    const snapshot = vi.fn(() => resolve);
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopesSnapshot: snapshot, portalMembership: true });
    pair();
    const portal = registry.issuePortal({ email: "portal@example.test", grant: "g".repeat(43), scopes: ["client"] });
    registry.revalidateEmailSessions();
    expect(snapshot).not.toHaveBeenCalled();
    registry.issue({ label: "first", email: "one@example.test", scopes: ["client"] });
    registry.issue({ label: "second", email: "two@example.test", scopes: ["client"] });
    snapshot.mockClear(); resolve.mockClear();
    registry.revalidateEmailSessions();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls.map(([email]) => email)).toEqual(["one@example.test", "two@example.test"]);
    expect(registry.authenticate(portal.token)?.membershipAuthority).toBe("portal");
  });

  it("fails closed for every eligible account when a snapshot fails, without using the fallback", () => {
    let unavailable = false;
    const fallback = vi.fn(() => ["admin" as const, "client" as const]);
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: fallback,
      emailScopesSnapshot: () => { if (unavailable) throw new Error("private membership failure"); return () => ["client"]; },
    });
    const paired = pair();
    const first = registry.issue({ label: "first", email: "one@example.test", scopes: ["client"] });
    const second = registry.issue({ label: "second", email: "two@example.test", scopes: ["client"] });
    unavailable = true;
    registry.revalidateEmailSessions();
    expect(registry.authenticate(first.token)).toBeNull();
    expect(registry.authenticate(second.token)).toBeNull();
    expect(registry.authenticate(paired.token)?.id).toBe(paired.session.id);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("restores valid email and paired sessions after clean shutdown, and rechecks one snapshot during load", () => {
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"] });
    const email = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    const paired = pair();
    expect(existsSync(`${file()}.open`)).toBe(true);
    if (process.platform !== "win32") expect(statSync(`${file()}.open`).mode & 0o777).toBe(0o600);
    registry.close(); registry.close();
    expect(existsSync(`${file()}.open`)).toBe(false);
    expect(() => registry.authenticate(email.token)).toThrow("closed");
    const snapshot = vi.fn(() => () => ["client" as const]);
    const loaded = new SessionRegistry({ file: file(), now: () => clock, emailScopesSnapshot: snapshot });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(loaded.authenticate(email.token)?.id).toBe(email.session.id);
    expect(loaded.authenticate(paired.token)?.id).toBe(paired.session.id);
    loaded.close();
  });

  it("revokes restored email sessions if the constructor membership snapshot fails", () => {
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"] });
    const email = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    const paired = pair(); registry.close();
    const unavailable = new SessionRegistry({ file: file(), now: () => clock, emailScopesSnapshot: () => { throw new Error("unavailable"); } });
    expect(unavailable.authenticate(email.token)).toBeNull();
    unavailable.close();
    const restored = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"] });
    expect(restored.authenticate(email.token)).toBeNull();
    expect(restored.authenticate(paired.token)?.id).toBe(paired.session.id);
    restored.close();
  });

  it("never revives revoked email bearers after persistence failure, unclean restart, and membership restoration", () => {
    let allowed = true;
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => allowed ? ["client"] : null });
    const paired = pair();
    const email = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    const { ticket } = registry.issueStreamTicket(email.session.id);
    const saved = readFileSync(file(), "utf8");
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    // The real session file and boot marker stay on disk; every atomic write, including a clean close, now fails.
    const writes = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("EIO: private-path-and-token"); });
    allowed = false;
    registry.revalidateEmailSessions();
    expect(registry.authenticate(email.token)).toBeNull();
    expect(registry.redeemStreamTicket(ticket)).toBeNull();
    expect(readFileSync(file(), "utf8")).toBe(saved);
    expect(existsSync(`${file()}.open`)).toBe(true);
    expect(() => registry.close()).toThrow("Could not safely close session storage.");
    expect(() => new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"] })).toThrow("Could not establish safe session storage.");
    expect(logger.mock.calls.flat().join(" ")).not.toContain("private-path-and-token");
    writes.mockRestore(); allowed = true;
    const restarted = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"] });
    expect(restarted.authenticate(email.token)).toBeNull();
    expect(restarted.authenticate(paired.token)?.id).toBe(paired.session.id);
    restarted.close();
    const cleanRestart = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"] });
    expect(cleanRestart.authenticate(email.token)).toBeNull();
    expect(cleanRestart.authenticate(paired.token)?.id).toBe(paired.session.id);
    cleanRestart.close();
  });

  it("drops account and portal sessions but preserves paired phones after any unclean restart", () => {
    registry = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"], portalMembership: true });
    const paired = pair();
    const account = registry.issue({ label: "browser", email: "person@example.test", scopes: ["client"] });
    const portal = registry.issuePortal({ email: "person@example.test", grant: "g".repeat(43), scopes: ["client"] });
    const restarted = new SessionRegistry({ file: file(), now: () => clock, emailScopes: () => ["client"], portalMembership: true });
    expect(restarted.authenticate(account.token)).toBeNull();
    expect(restarted.authenticate(portal.token)).toBeNull();
    expect(restarted.authenticate(paired.token)?.id).toBe(paired.session.id);
    restarted.close();
  });

  it("refuses to load persisted sessions when the marker cannot be established on the real filesystem", () => {
    const blocked = join(dir, "blocked.json");
    const paired = pair();
    writeFileSync(blocked, readFileSync(file(), "utf8"));
    mkdirSync(`${blocked}.open`); // An atomic file replace cannot overwrite a directory, even as root.
    expect(() => new SessionRegistry({ file: blocked, now: () => clock })).toThrow("Could not establish safe session storage.");
    expect(readFileSync(blocked, "utf8")).toContain(paired.session.id);
  });

  it("still reduces the in-memory set when persisting a prune fails", () => {
    pair();
    clock += SESSION_TTL_MS + 1;
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    const writes = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("EIO: the session file is unwritable"); });
    expect(() => registry.list(), "the heartbeat prunes through isLive(), where a throw would exit the process").not.toThrow();
    expect(registry.list()).toEqual([]);
    expect(logger.mock.calls.flat().join(" ")).toContain("Could not persist session pruning.");
    writes.mockRestore();
  });

  it("stores only a hash, owner-only, and reloads from disk", () => {
    const { token, session } = pair();
    const onDisk = readFileSync(file(), "utf8");
    expect(onDisk).not.toContain(token);
    expect(onDisk).toContain(session.id);
    if (process.platform !== "win32") expect(statSync(file()).mode & 0o777).toBe(0o600); // Windows has no POSIX modes
    const reloaded = new SessionRegistry({ file: file(), now: () => clock });
    expect(reloaded.authenticate(token)?.id).toBe(session.id);
    expect(reloaded.authenticate("omb_sess_nope")).toBeNull();
  });

  it("names each device's person when asked, and leaves it out when that is just the label", () => {
    const mac = pair("Chrome on Mac");
    pair("iPhone");
    const named = registry.list((record) => (record.id === mac.session.id ? "Ada" : record.label));
    expect(named.map((s) => [s.label, s.person])).toEqual([["Chrome on Mac", "Ada"], ["iPhone", undefined]]);
    expect(registry.list().every((s) => s.person === undefined)).toBe(true);
  });

  it("expires after 30 days and can be revoked", () => {
    const { token, session } = pair();
    clock += SESSION_TTL_MS - 1;
    expect(registry.authenticate(token)?.id).toBe(session.id);
    clock += 2;
    expect(registry.authenticate(token)).toBeNull();
    const other = pair("iPad");
    expect(registry.list().map((s) => s.label)).toEqual(["iPad"]);
    expect(registry.revoke(other.session.id)).toBe(true);
    expect(registry.revoke(other.session.id)).toBe(false);
    expect(registry.authenticate(other.token)).toBeNull();
  });

  it("updates last-seen at most once a minute so reads stay cheap", () => {
    const { token } = pair();
    const before = statSync(file()).mtimeMs;
    clock += 1_000;
    registry.authenticate(token);
    expect(registry.list()[0]?.lastSeenAt).toBe(clock - 1_000);
    clock += 60_000;
    registry.authenticate(token);
    expect(registry.list()[0]?.lastSeenAt).toBe(clock);
    expect(statSync(file()).mtimeMs).toBeGreaterThanOrEqual(before);
  });

  it("opens an access token that lasts exactly its term, never renews, and stays one after a restart", () => {
    const term = 90 * 24 * 3_600_000;
    const { code } = registry.openPairing({ label: "Nightly CI", scopes: ["client"], tokenTtlMs: term });
    const paired = registry.exchange({ code, label: "", source: "ci" });
    if (!paired.ok) throw new Error(paired.error);
    expect(paired.session).toMatchObject({ label: "Nightly CI", scopes: ["client"], token: true, expiresAt: clock + term });
    clock += term - 60_000;
    expect(registry.authenticate(paired.token)?.id).toBe(paired.session.id);
    expect(registry.renew(paired.session.id)).toBe(false);
    expect(new SessionRegistry({ file: file(), now: () => clock }).list()).toMatchObject([{ id: paired.session.id, token: true, expiresAt: paired.session.expiresAt }]);
    clock += 60_001;
    expect(registry.authenticate(paired.token)).toBeNull();
  });

  it("never makes a token of a browser sign-in, and caps a token at the longest session", () => {
    const browser = registry.openPairing({ browser: true, tokenTtlMs: 3_600_000 });
    const signedIn = registry.exchange({ code: browser.credential, label: "", source: "b", browser: true });
    expect(signedIn.ok && signedIn.session.token).toBeFalsy();
    const { code } = registry.openPairing({ tokenTtlMs: SESSION_MAX_AGE_MS * 2 });
    const long = registry.exchange({ code, label: "", source: "c" });
    expect(long.ok && long.session.expiresAt).toBe(clock + SESSION_MAX_AGE_MS);
  });

  it("renews a session with half its term or less left, and never revives an expired one", () => {
    const { token, session } = pair();
    clock += SESSION_TTL_MS / 2 - 60_000;
    expect(registry.renew(session.id)).toBe(false);
    expect(registry.list()[0]?.expiresAt).toBe(session.expiresAt);
    clock += 120_000;
    expect(registry.renew(session.id)).toBe(true);
    expect(registry.list()[0]?.expiresAt).toBe(clock + SESSION_TTL_MS);
    expect(registry.renew(session.id)).toBe(false);
    clock += SESSION_TTL_MS - 1;
    expect(registry.authenticate(token)?.id).toBe(session.id);
    expect(registry.renew(session.id)).toBe(true);
    const reloaded = new SessionRegistry({ file: file(), now: () => clock });
    expect(reloaded.list()[0]?.expiresAt).toBe(clock + SESSION_TTL_MS);
    const quiet = pair("iPad");
    clock += SESSION_TTL_MS + 1;
    expect(registry.renew(quiet.session.id)).toBe(false);
    expect(registry.authenticate(quiet.token)).toBeNull();
  });

  it("stops renewing at the absolute cap counted from pairing", () => {
    const { token, session } = pair();
    const cap = session.createdAt + SESSION_MAX_AGE_MS;
    let last = session.expiresAt;
    for (let i = 0; i < 20; i += 1) {
      clock = last - SESSION_TTL_MS / 2;
      registry.renew(session.id);
      const now = registry.list()[0]?.expiresAt ?? 0;
      expect(now).toBeLessThanOrEqual(cap);
      expect(now).toBeGreaterThanOrEqual(last);
      last = now;
    }
    expect(last).toBe(cap);
    clock = cap - 1;
    expect(registry.authenticate(token)?.id).toBe(session.id);
    expect(registry.renew(session.id)).toBe(false);
    clock = cap + 1;
    expect(registry.authenticate(token)).toBeNull();
  });

  it("applies the cap to a session paired long before this version", () => {
    const day = 24 * 60 * 60_000;
    const old = {
      id: "old-device", tokenHash: "0".repeat(64), label: "old laptop", scopes: ["admin"],
      createdAt: clock - 160 * day, lastSeenAt: clock - day, expiresAt: clock + 15 * day,
    };
    const older = { ...old, id: "older-device", tokenHash: "1".repeat(64), createdAt: clock - 175 * day };
    writeFileSync(file(), JSON.stringify({ version: 1, sessions: [old, older] }));
    const loaded = new SessionRegistry({ file: file(), now: () => clock });
    expect(loaded.renew("old-device")).toBe(true);
    expect(loaded.list()[0]?.expiresAt).toBe(old.createdAt + SESSION_MAX_AGE_MS);
    expect(loaded.renew("older-device")).toBe(false);
    expect(loaded.list()[1]?.expiresAt).toBe(older.expiresAt);
  });

  it("reads whole days from the environment and falls back on anything else", () => {
    const day = 24 * 60 * 60_000;
    expect(daysMs(undefined, 30)).toBe(30 * day);
    expect(daysMs("7", 30)).toBe(7 * day);
    for (const bad of ["0", "-1", "0.5", "soon", "1e308", "3651", ""]) expect(daysMs(bad, 30)).toBe(30 * day);
    expect(daysMs("3650", 30)).toBe(3650 * day);
  });

  it("gives a cookie whole seconds, never less than one", () => {
    expect(cookieMaxAgeSeconds({ expiresAt: 10_500 }, 0)).toBe(10);
    expect(cookieMaxAgeSeconds({ expiresAt: 100 }, 0)).toBe(1);
    expect(cookieMaxAgeSeconds({ expiresAt: 0 }, 5_000)).toBe(1);
  });
});

describe("stream tickets", () => {
  it("are single use, short-lived, and die with their session", () => {
    const { session } = pair();
    const { ticket } = registry.issueStreamTicket(session.id);
    expect(registry.redeemStreamTicket(ticket)?.id).toBe(session.id);
    expect(registry.redeemStreamTicket(ticket)).toBeNull();
    const { ticket: late } = registry.issueStreamTicket(session.id);
    clock += STREAM_TICKET_TTL_MS + 1;
    expect(registry.redeemStreamTicket(late)).toBeNull();
    const { ticket: orphan } = registry.issueStreamTicket(session.id);
    registry.revoke(session.id);
    expect(registry.redeemStreamTicket(orphan)).toBeNull();
  });
});

describe("admin scope only (an OMB Cloud home is personal: server/cloud-owner.ts)", () => {
  const PERSONAL = "My Cloud is personal: only your own devices can connect.";
  it("opens, redeems, issues and accepts nothing without admin scope; the owner's devices are unaffected", () => {
    // Made before the rule applies (as a stored session is at boot).
    const earlier = registry.openPairing({ scopes: ["client"], label: "Guest phone" });
    const stored = registry.exchange({ code: earlier.credential, label: "Guest phone", source: "a" });
    expect(stored.ok).toBe(true);
    const ticket = stored.ok ? registry.issueStreamTicket(stored.session.id).ticket : "";
    const openWindow = registry.openPairing({ scopes: ["client"] });
    const owner = registry.exchange({ code: registry.openPairing().credential, label: "Mac", source: "a" });
    registry.requireAdmin(userError("serverError.cloud.personal"));
    expect(() => registry.openPairing({ scopes: ["client"] })).toThrow(PERSONAL);
    expect(registry.exchange({ code: openWindow.credential, label: "Guest", source: "b" })).toEqual({ ok: false, status: 403, code: "cloud_personal", error: PERSONAL, errorKey: "serverError.cloud.personal" });
    expect(() => registry.issue({ label: "Friend", scopes: ["client"], email: "friend@example.test" })).toThrow(PERSONAL);
    expect(() => registry.issuePortal({ email: "friend@example.test", grant: "g".repeat(43), scopes: ["client"] })).toThrow(PERSONAL);
    if (!stored.ok || !owner.ok) throw new Error("unreachable");
    expect(registry.authenticate(stored.token)).toBeNull();
    expect(registry.redeemStreamTicket(ticket)).toBeNull();
    expect(registry.isLive(stored.session.id)).toBe(false);
    expect(registry.authenticate(owner.token)?.id).toBe(owner.session.id);
    expect(registry.isLive(owner.session.id)).toBe(true);
    const next = registry.exchange({ code: registry.openPairing({ scopes: ["admin"] }).credential, label: "Phone", source: "c" });
    expect(next.ok).toBe(true);
  });
});

describe("telling the server a session opened", () => {
  it("names every session opened by pairing or sign-in, with its scopes", () => {
    const opened: string[][] = [];
    registry.onSessionIssued((session) => opened.push(session.scopes));
    const { code } = registry.openPairing({ label: "Phone", scopes: ["client"] });
    expect(registry.exchange({ code, label: "Phone", source: "10.0.0.9" }).ok).toBe(true);
    registry.issue({ label: "Laptop", scopes: ["admin", "client"] });
    expect(opened).toEqual([["client"], ["admin", "client"]]);
  });

  it("tells listeners the label the admin gave the code, apart from the device's own label", () => {
    const heard: string[] = [];
    registry.onSessionIssued((session) => heard.push(session.pairingLabel));
    const { code } = registry.openPairing({ label: "Jessica", scopes: ["client"] });
    const paired = registry.exchange({ code, label: "iPhone", source: "10.0.0.9", platform: "ios" });
    if (!paired.ok) throw new Error(paired.error);
    // The app's own label stays the session's, so its device kind still reads as a phone.
    expect(paired.session.label).toBe("iPhone");
    expect(paired.session.deviceKind).toBe("phone");
    expect(heard[0]).toBe("Jessica");
    registry.issue({ label: "Script", scopes: ["admin"] });
    expect(heard[1]).toBe("");
  });
});

describe("a member's own phone on a Team Cloud", () => {
  const ADA = { email: "ada@acme.test", role: "member" as const };
  const HOUR = 60 * 60_000;
  /** Ada's session from the Admin's signed pairing, as the desktop gets it. */
  const fromAdmin = (member: { email: string; role: "owner" | "admin" | "member" } = ADA) => {
    const { code } = registry.openPairing({ scopes: ["client"], member });
    const paired = registry.exchange({ code, label: "Desktop", source: "a" });
    if (!paired.ok) throw new Error(paired.error);
    return registry.authenticate(paired.token)!;
  };
  /** A code Ada made from that session, redeemed by her phone. */
  const phoneOf = (session: { email?: string; teamRole?: "owner" | "admin" | "member"; createdAt: number; memberCheckedAt?: number }) => {
    const { code } = registry.openPairing({ scopes: ["client"], member: { email: session.email!, role: session.teamRole! }, memberCheckedAt: session.memberCheckedAt ?? session.createdAt });
    const paired = registry.exchange({ code, label: "Ada's phone", source: "p" });
    if (!paired.ok) throw new Error(paired.error);
    return paired;
  };

  it("opens a session with her address and role that ends within the hour of the Admin's last check, not of the scan", () => {
    const desktop = fromAdmin();
    clock += 40 * 60_000;
    const phone = phoneOf(desktop);
    const record = registry.authenticate(phone.token)!;
    expect(record).toMatchObject({ email: ADA.email, teamRole: "member", membershipAuthority: "team", scopes: ["client"], memberCheckedAt: desktop.createdAt });
    expect(record.expiresAt).toBe(desktop.createdAt + HOUR);
    clock = record.expiresAt - 60_000;
    expect(registry.renew(record.id), "renewing never moves past the Admin's check").toBe(false);
    expect(registry.authenticate(phone.token)?.expiresAt).toBe(desktop.createdAt + HOUR);
    clock = desktop.createdAt + HOUR;
    expect(registry.authenticate(phone.token)).toBeNull();
  });

  it("lives on while the Admin keeps vouching for her in the same role, and ends after a removal or a role change", () => {
    const desktop = fromAdmin();
    const phone = phoneOf(desktop);
    clock += 45 * 60_000;
    fromAdmin();
    expect(registry.authenticate(phone.token)?.expiresAt, "the desktop's silent renewal keeps the phone signed in").toBe(clock + HOUR);
    clock += 45 * 60_000;
    fromAdmin({ ...ADA, role: "admin" });
    const end = registry.authenticate(phone.token)!.expiresAt;
    expect(end, "a phone opened as a member never rides an admin's check").toBe(clock - 45 * 60_000 + HOUR);
    fromAdmin({ email: "cleo@acme.test", role: "member" });
    expect(registry.authenticate(phone.token)!.expiresAt, "someone else's check moves nothing").toBe(end);
    clock = end;
    expect(registry.authenticate(phone.token), "no check within the hour: removed from the team, the phone signs out").toBeNull();
  });

  it("ends every session of a removed member, one stored without a role too; a role change ends only the other roles", () => {
    const desktop = fromAdmin();
    registry.close();
    const stored = JSON.parse(readFileSync(file(), "utf8"));
    for (const session of stored.sessions) delete session.teamRole;
    writeFileSync(file(), JSON.stringify(stored));
    registry = new SessionRegistry({ file: file(), now: () => clock });
    expect(registry.revokeMember(ADA.email)).toBe(1);
    expect(registry.list().map((session) => session.id)).not.toContain(desktop.id);
    const member = fromAdmin();
    const admin = fromAdmin({ ...ADA, role: "admin" });
    expect(registry.revokeMember(ADA.email, "admin")).toBe(1);
    expect(registry.list().map((session) => session.id)).toEqual(expect.arrayContaining([admin.id]));
    expect(registry.list().map((session) => session.id)).not.toContain(member.id);
  });

  it("never stretches a session the Admin opened itself", () => {
    const desktop = fromAdmin();
    clock += 30 * 60_000;
    fromAdmin();
    expect(registry.list().find((session) => session.id === desktop.id)?.expiresAt).toBe(desktop.createdAt + HOUR);
  });

  it("counts as her phone only a session her own code opened, while it lives, and signs it out when removed", () => {
    const desktop = fromAdmin();
    const phone = phoneOf(desktop);
    registry.issue({ label: "Laptop", scopes: ["admin", "client"] });
    const { code } = registry.openPairing({ label: "Phone", scopes: ["client"] });
    expect(registry.exchange({ code, label: "Someone's phone", source: "q" }).ok).toBe(true);
    expect(registry.memberPhones()).toEqual([expect.objectContaining({ id: phone.session.id, label: "Ada's phone", email: ADA.email, teamRole: "member" })]);
    expect(registry.memberPhones().map((session) => session.id), "the app's own sign-in is not a phone").not.toContain(desktop.id);
    expect(registry.revoke(phone.session.id)).toBe(true);
    expect(registry.authenticate(phone.token)).toBeNull();
    expect(registry.memberPhones()).toEqual([]);
    const later = phoneOf(fromAdmin());
    clock = registry.authenticate(later.token)!.expiresAt;
    expect(registry.memberPhones(), "an ended phone is not listed").toEqual([]);
  });

  it("sends an empty pairingLabel to onSessionIssued for script tokens", () => {
    const heard: string[] = [];
    registry.onSessionIssued((session) => heard.push(session.pairingLabel));
    const { code } = registry.openPairing({ label: "Nightly CI", scopes: ["client"], tokenTtlMs: HOUR });
    expect(registry.exchange({ code, label: "CI runner", source: "ci" }).ok).toBe(true);
    expect(heard).toEqual([""]);
  });
});

describe("whether someone other than the server's own person has signed in", () => {
  const pair = (input: Parameters<SessionRegistry["openPairing"]>[0]) => {
    const { credential } = registry.openPairing(input);
    expect(registry.exchange({ code: credential, label: input?.label ?? "", source: "10.0.0.7" }).ok).toBe(true);
  };

  it("counts nobody for a code or link that is only open", () => {
    registry.openPairing({ scopes: ["client"], label: "Kitchen phone" });
    registry.openPairing({ scopes: ["client"], label: "Guest", audience: "guest" });
    expect(registry.hasChatOnlyAccess()).toBe(true);
    expect(registry.hasOtherPeople()).toBe(false);
  });

  it("counts nobody for the person's own admin device or a device shared to their own", () => {
    pair({ scopes: ["admin", "client"], label: "Ada's laptop" });
    pair({ scopes: ["client"], label: "Ada's phone", audience: "own" });
    expect(registry.hasOtherPeople()).toBe(false);
  });

  it("counts a device paired to chat only once it has signed in", () => {
    pair({ scopes: ["client"], label: "Kitchen phone" });
    expect(registry.hasOtherPeople()).toBe(true);
  });

  it("counts a guest who opened their link", () => {
    pair({ scopes: ["client"], label: "Guest", audience: "guest" });
    expect(registry.hasOtherPeople()).toBe(true);
  });

  it("says a guest may sign in while a link made for one is open, but not for the person's own link", () => {
    registry.openPairing({ scopes: ["client"], label: "Ada's phone", audience: "own" });
    expect(registry.guestMaySignIn()).toBe(false);
    registry.openPairing({ scopes: ["client"], label: "Guest", audience: "guest" });
    expect(registry.hasGuests(), "nobody has signed in yet").toBe(false);
    expect(registry.guestMaySignIn()).toBe(true);
  });

  it("says a guest may sign in through a chat-only code or device not marked as the person's own", () => {
    registry.openPairing({ scopes: ["admin", "client"], label: "Ada's laptop" });
    expect(registry.guestMaySignIn(), "a full-access code is the person's own").toBe(false);
    const opened = registry.openPairing({ scopes: ["client"], label: "CLI client" });
    expect(registry.guestMaySignIn(), "an open chat-only code").toBe(true);
    registry.exchange({ code: opened.code, label: "CLI client", source: "cli" });
    expect(registry.guestMaySignIn(), "a chat-only device that signed in").toBe(true);
  });

  it("does not count a team member's chat-only code as a guest", () => {
    registry.openPairing({ scopes: ["client"], label: "Ben's phone", member: { email: "ben@acme.test", role: "member" } });
    expect(registry.guestMaySignIn()).toBe(false);
  });
});

describe("a copy of MausBot (an installation)", () => {
  const MBX = "mbx_" + "A".repeat(22), OTHER = "mbx_" + "B".repeat(22);
  type Open = Parameters<SessionRegistry["openPairing"]>[0];
  /** `presents`: the installation the exchange names; null names none. */
  const pair = (opts: Open = {}, presents: string | null = opts.installation ?? null) => {
    const { code } = registry.openPairing({ label: "MausBot (Chrome)", ...opts });
    return registry.exchange({ code, label: "", source: "a", ...(presents === null ? {} : { installation: presents }) });
  };
  const token = (result: ReturnType<typeof pair>) => { if (!result.ok) throw new Error(result.error); return result.token; };
  const refusedAsRemoved = (open: () => unknown) => {
    try { open(); } catch (error) { return (error as { code?: unknown; status?: unknown }).code === "installation_removed" && (error as { status?: unknown }).status === 403; }
    return false;
  };

  it("redeems a bound code only for its own installation, and an ordinary code never makes a MausBot session", () => {
    expect(pair({ installation: MBX }, OTHER)).toMatchObject({ ok: false, status: 401, code: "pairing_code_wrong" });
    expect(pair({ installation: MBX }, null)).toMatchObject({ ok: false, code: "pairing_code_wrong" });
    const paired = pair({ installation: MBX });
    expect(paired.ok && paired.session.installation).toBe(MBX);
    const unbound = pair({}, OTHER);
    expect(unbound.ok, "the device pairs").toBe(true);
    expect(unbound.ok && unbound.session.installation, "but claiming a copy's ID on redeem makes it no copy of MausBot").toBeUndefined();
    const { code } = registry.openPairing({ label: "Pasted" });
    const pasted = registry.exchange({ code, label: "", source: "a", installation: MBX, fromExtension: true });
    expect(pasted.ok && pasted.session.installation, "a pasted code redeemed from MausBot's own origin is that copy's, so its gate holds").toBe(MBX);
    registry.revokeInstallation(OTHER);
    const again = registry.openPairing({ label: "Pasted" });
    expect(registry.exchange({ code: again.code, label: "", source: "a", installation: OTHER, fromExtension: true }), "and a removed copy can't come back that way").toMatchObject({ ok: false, code: "installation_removed" });
  });

  it("refuses an installation that is not one, and renewal without an installation", () => {
    expect(pairingRequest({ installation: "mbx_nope" })).toHaveProperty("error");
    expect(pairingRequest({ renewal: true })).toHaveProperty("error");
    expect(pairingRequest({ installation: MBX, renewal: true })).toEqual({ installation: MBX, renewal: true });
    expect(pairingRequest({ installation: MBX, restore: true }), "no HTTP body lifts a removal").toEqual({ installation: MBX });
  });

  it("a removal sticks: no code, renewal or not, pairs the copy again until a fresh sign-in this place trusts", () => {
    const one = token(pair({ installation: MBX })), two = token(pair({ installation: MBX }));
    const kept = token(pair({ installation: OTHER }));
    const open = registry.openPairing({ installation: MBX });
    expect(registry.revokeInstallation(MBX)).toBe(2);
    expect(registry.authenticate(one)).toBeNull();
    expect(registry.authenticate(two)).toBeNull();
    expect(registry.authenticate(kept)).not.toBeNull();
    expect(registry.exchange({ code: open.code, label: "", source: "b", installation: MBX }).ok, "its open codes closed").toBe(false);
    expect(registry.sessionEnd(one)).toBe("installation_removed");
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, renewal: true })), "a renewal").toBe(true);
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX })), "an unmarked code").toBe(true);
    registry.close();
    registry = new SessionRegistry({ file: file(), now: () => clock });
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, renewal: true })), "the removal survives a restart").toBe(true);
    expect(registry.sessionEnd(one), "and so does why its sessions ended").toBe("installation_removed");
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, renewal: true, restore: true })), "a renewal never restores").toBe(true);
    expect(pair({ installation: MBX, restore: true }).ok, "a fresh sign-in this place trusts lifts it").toBe(true);
    expect(pair({ installation: MBX, renewal: true }).ok).toBe(true);
  });

  it("refuses at redeem a code for a copy removed after the code was made, and never lifts the removal there", () => {
    const { code } = registry.openPairing({ installation: MBX, member: { email: "a@example.com", role: "member" } });
    registry.revokeInstallation(MBX, "b@example.com");
    expect(registry.exchange({ code, label: "", source: "a", installation: MBX }).ok, "another member's removal leaves this code").toBe(true);
    const later = registry.openPairing({ installation: MBX, member: { email: "a@example.com", role: "member" } });
    registry.revokeInstallation(MBX);
    expect(registry.exchange({ code: later.code, label: "", source: "a", installation: MBX }).ok, "the removal closed it").toBe(false);
  });

  it("removes a copy for one Team Cloud member only, so a teammate who learns the ID ends nobody else's", () => {
    const ada = { email: "ada@example.com", role: "member" as const }, bo = { email: "bo@example.com", role: "member" as const };
    const adas = token(pair({ installation: MBX, member: ada })), bos = token(pair({ installation: MBX, member: bo }));
    expect(registry.revokeInstallation(MBX, "ADA@example.com ")).toBe(1);
    expect(registry.authenticate(adas)).toBeNull();
    expect(registry.authenticate(bos), "the teammate's session of the same ID lives on").not.toBeNull();
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, member: ada, renewal: true }))).toBe(true);
    expect(pair({ installation: MBX, member: bo, renewal: true }).ok, "and their renewals still pair").toBe(true);
    expect(pair({ installation: MBX, member: ada, restore: true }).ok, "the member's own fresh sign-in lifts theirs").toBe(true);
  });

  it("one person's fresh sign-in lifts a removal for them alone: the owner's removal still holds for everyone else", () => {
    const bob = { email: "bob@example.com", role: "member" as const };
    registry.revokeInstallation(MBX);
    expect(pair({ installation: MBX, member: bob, restore: true }).ok, "Bob signed this copy in again himself").toBe(true);
    expect(pair({ installation: MBX, member: bob, renewal: true }).ok, "so it renews for him").toBe(true);
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, renewal: true })), "the owner's removal still holds for the owner").toBe(true);
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, member: { email: "cy@example.com", role: "member" }, renewal: true })), "and for anyone else").toBe(true);
    registry.close();
    registry = new SessionRegistry({ file: file(), now: () => clock });
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, renewal: true })), "after a restart too").toBe(true);
    expect(pair({ installation: MBX, member: bob, renewal: true }).ok).toBe(true);
    expect(pair({ installation: MBX, restore: true }).ok, "the owner's own fresh sign-in lifts it for everyone").toBe(true);
    expect(pair({ installation: MBX, renewal: true }).ok).toBe(true);
  });

  it("an account sign-in this place makes itself lifts the removal for that person", () => {
    registry.revokeInstallation(MBX);
    registry.issue({ label: "MausBot (Chrome)", scopes: ["client"], email: "a@example.com", installation: MBX });
    expect(pair({ installation: MBX, account: { email: "A@example.com" }, renewal: true }).ok).toBe(true);
    expect(refusedAsRemoved(() => registry.openPairing({ installation: MBX, renewal: true })), "not for anyone else").toBe(true);
  });

  it("lists a copy by an opaque key, never its installation ID, and Devices removes the whole copy", () => {
    const first = pair({ installation: MBX });
    pair({ installation: MBX });
    expect(first.ok && first.session.installation, "the copy that redeemed learns its own").toBe(MBX);
    const listed = registry.list().filter((s) => s.installation);
    expect(listed).toHaveLength(2);
    expect(JSON.stringify(registry.list())).not.toContain(MBX);
    expect(listed[0]!.installation).toMatch(/^mbg_[\w-]{22}$/);
    expect(listed[1]!.installation, "one copy shows as one device").toBe(listed[0]!.installation);
    const plain = registry.issue({ label: "Laptop", scopes: ["admin", "client"] });
    expect(registry.removeDevice(first.ok ? first.session.id : "")).toBe(true);
    expect(registry.list().some((s) => s.installation), "both of the copy's sessions ended").toBe(false);
    expect(registry.removeDevice(plain.session.id)).toBe(true);
  });
});

describe("why a session credential stopped working", () => {
  it("tells expired, signed out, unknown, and team changes apart", () => {
    const { code } = registry.openPairing({ label: "Phone", tokenTtlMs: 60_000 });
    const short = registry.exchange({ code, label: "", source: "a" });
    if (!short.ok) throw new Error(short.error);
    clock += 60_001;
    expect(registry.authenticate(short.token)).toBeNull();
    expect(registry.sessionEnd(short.token), "still on file, past its time").toBe("session_expired");
    registry.openPairings();
    expect(registry.sessionEnd(short.token), "pruned, remembered").toBe("session_expired");
    const signedOut = registry.issue({ label: "Laptop", scopes: ["admin", "client"] });
    registry.revoke(signedOut.session.id);
    expect(registry.sessionEnd(signedOut.token)).toBe("session_revoked");
    expect(registry.sessionEnd("omb_sess_never")).toBe("session_unknown");

    const ada = { email: "ada@acme.test", role: "member" as const };
    const paired = (member: { email: string; role: "member" | "admin" }) => {
      const opened = registry.openPairing({ scopes: ["client"], member });
      const result = registry.exchange({ code: opened.code, label: "Desktop", source: "a" });
      if (!result.ok) throw new Error(result.error);
      return result.token;
    };
    const asMember = paired(ada);
    registry.revokeMember(ada.email, "admin");
    expect(registry.sessionEnd(asMember)).toBe("session_role_changed");
    const again = paired(ada);
    registry.revokeMember(ada.email);
    expect(registry.sessionEnd(again)).toBe("team_left");
    const bo = { email: "bo@acme.test", role: "member" as const };
    const lapsed = paired(bo);
    clock += 400 * 24 * 3_600_000;
    registry.revokeMember(bo.email);
    expect(registry.sessionEnd(lapsed), "a session that had already run out, then its person left: the team-left page").toBe("team_left");
  });

  it("forgets an end after thirty days, and keeps at most the newest ten thousand", () => {
    const old = registry.issue({ label: "Laptop", scopes: ["admin", "client"] });
    registry.revoke(old.session.id);
    clock += ENDED_KEEP_MS;
    expect(registry.sessionEnd(old.token)).toBe("session_unknown");
    const first = registry.issue({ label: "First", scopes: ["client"] });
    registry.revoke(first.session.id);
    const newest = registry.issue({ label: "Newest", scopes: ["client"] });
    registry.close();
    const stored = JSON.parse(readFileSync(file(), "utf8"));
    expect(JSON.stringify(stored), "digests only, never a token").not.toContain("omb_sess_");
    const filler = Array.from({ length: ENDED_MAX }, (_, i) => ({ tokenHash: i.toString(16).padStart(64, "0"), reason: "session_revoked", at: clock }));
    writeFileSync(file(), JSON.stringify({ ...stored, ended: [...stored.ended, ...filler] }));
    registry = new SessionRegistry({ file: file(), now: () => clock });
    registry.revoke(newest.session.id);
    expect(JSON.parse(readFileSync(file(), "utf8")).ended).toHaveLength(ENDED_MAX);
    expect(registry.sessionEnd(first.token), "the oldest went first").toBe("session_unknown");
    expect(registry.sessionEnd(newest.token)).toBe("session_revoked");
  });
});

describe("RBAC role validation and revocation", () => {
  it.each(["INVALID", "", "__proto__", "constructor", "prototype"])(
    "fails closed when sessions.json contains malformed or reserved role %j",
    (badRole) => {
      const opened = registry.openPairing({ label: "Shop tablet", role: "shop" });
      const paired = registry.exchange({ code: opened.code, label: "Shop tablet", source: "10.0.0.2" });
      if (!paired.ok) throw new Error(paired.error);
      expect(paired.session.role).toBe("shop");
      registry.close();

      const saved = JSON.parse(readFileSync(file(), "utf8")) as { sessions: Array<Record<string, unknown>> };
      saved.sessions[0]!.role = badRole;
      writeFileSync(file(), JSON.stringify(saved));

      const reloaded = new SessionRegistry({ file: file(), now: () => clock });
      expect(reloaded.authenticate(paired.token)).toBeNull();
      expect(reloaded.list()).toEqual([]);
      reloaded.close();
    },
  );

  it("reloads sessions with a valid role intact", () => {
    const opened = registry.openPairing({ label: "Shop tablet", role: "shop", scopes: ["admin", "client"] });
    const paired = registry.exchange({ code: opened.code, label: "Shop tablet", source: "10.0.0.2" });
    if (!paired.ok) throw new Error(paired.error);
    expect(paired.session.role).toBe("shop");
    expect(paired.session.scopes).toEqual(["client"]);
    registry.close();

    const reloaded = new SessionRegistry({ file: file(), now: () => clock });
    const authed = reloaded.authenticate(paired.token);
    expect(authed?.role).toBe("shop");
    expect(authed?.scopes).toEqual(["client"]);
    reloaded.close();
  });

  it.each(["", "BAD", "__proto__", "constructor", "prototype"])(
    "openPairing rejects invalid or reserved role name %j",
    (badRole) => {
      expect(() => registry.openPairing({ label: "Bad", role: badRole })).toThrow(/Invalid role name/);
    },
  );

  it("revokeByRole revokes matching sessions and pending pairings, keeps others, persists, and returns exact count", () => {
    const shop1Open = registry.openPairing({ label: "Shop 1", role: "shop" });
    const shop1 = registry.exchange({ code: shop1Open.code, label: "Shop 1", source: "10.0.0.1" });
    if (!shop1.ok) throw new Error(shop1.error);
    const shop2Open = registry.openPairing({ label: "Shop 2", role: "shop" });
    const shop2 = registry.exchange({ code: shop2Open.code, label: "Shop 2", source: "10.0.0.2" });
    if (!shop2.ok) throw new Error(shop2.error);
    const shopPending = registry.openPairing({ label: "Shop pending", role: "shop" });
    const shopTicket = registry.issueStreamTicket(shop1.session.id).ticket;

    const otherOpen = registry.openPairing({ label: "Other role", role: "other" });
    const other = registry.exchange({ code: otherOpen.code, label: "Other role", source: "10.0.0.3" });
    if (!other.ok) throw new Error(other.error);
    const otherPending = registry.openPairing({ label: "Other pending", role: "other" });

    const phoneOpen = registry.openPairing({ label: "Phone", scopes: ["client"] });
    const phone = registry.exchange({ code: phoneOpen.code, label: "Phone", source: "10.0.0.4" });
    if (!phone.ok) throw new Error(phone.error);
    const admin = pair("Laptop", "10.0.0.5");

    const revokedIds: string[] = [];
    registry.onSessionRevoked((id) => revokedIds.push(id));

    expect(registry.revokeByRole("shop")).toBe(2);
    expect(revokedIds).toEqual([shop1.session.id, shop2.session.id]);

    expect(registry.authenticate(shop1.token)).toBeNull();
    expect(registry.authenticate(shop2.token)).toBeNull();
    expect(registry.sessionEnd(shop1.token)).toBe("session_revoked");
    expect(registry.redeemStreamTicket(shopTicket)).toBeNull();
    expect(registry.exchange({ code: shopPending.code, label: "Late shop", source: "10.0.0.6" }).ok).toBe(false);
    expect(registry.openPairings().map((p) => p.role)).toEqual(["other"]);

    expect(registry.authenticate(phone.token)?.id).toBe(phone.session.id);
    expect(registry.authenticate(admin.token)?.id).toBe(admin.session.id);
    expect(registry.authenticate(other.token)?.id).toBe(other.session.id);
    expect(registry.exchange({ code: otherPending.code, label: "Other 2", source: "10.0.0.7" }).ok).toBe(true);

    expect(registry.revokeByRole("shop")).toBe(0);

    registry.close();
    const reloaded = new SessionRegistry({ file: file(), now: () => clock });
    expect(reloaded.authenticate(shop1.token)).toBeNull();
    expect(reloaded.authenticate(shop2.token)).toBeNull();
    expect(reloaded.authenticate(phone.token)?.id).toBe(phone.session.id);
    expect(reloaded.authenticate(admin.token)?.id).toBe(admin.session.id);
    expect(reloaded.authenticate(other.token)?.id).toBe(other.session.id);
    reloaded.close();
  });
});
