import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTeamRoster, TEAM_ROSTER_ADMIN_PATH, teamRosterSignature } from "./cloud-team-roster.ts";
import { sessionMember } from "./routes/team-phone.ts";
import { SessionRegistry } from "./sessions.ts";

const HOUR = 60 * 60_000, MINUTE = 60_000;
const ADA = { email: "ada@acme.test", role: "member" as const };
const ADMIN = "https://cloud.example.test";
const SECRET = "s".repeat(43);

let dir: string, clock: number, registry: SessionRegistry;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-team-roster-"));
  clock = Date.UTC(2026, 10, 10, 9);
  registry = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
});
afterEach(() => { registry.close(); rmSync(dir, { recursive: true, force: true }); });

/** A browser sign-in the Admin signed for a member (the join page's Open, a User's team home). */
function browserSession(member: { email: string; role: "owner" | "admin" | "member" } = ADA) {
  const { credential } = registry.openPairing({ scopes: ["client"], member, browser: true, owner: member.email });
  const paired = registry.exchange({ code: credential, browser: true, label: "Safari on Mac", source: "b" });
  if (!paired.ok) throw new Error(paired.error);
  return paired.token;
}
/** A code the member made from that session ("Open on your phone", server/routes/team-phone.ts), redeemed by their phone. */
function phoneSession(token: string) {
  const owner = sessionMember(registry.authenticate(token)!)!;
  const { code } = registry.openPairing({ scopes: ["client"], member: owner.member, memberCheckedAt: owner.checkedAt });
  const paired = registry.exchange({ code, label: "Ada's phone", source: "p" });
  if (!paired.ok) throw new Error(paired.error);
  return paired.token;
}

/** The Admin as the Team Cloud meets it: checks the signature, answers each address's role from `roster`. */
function admin(roster: Record<string, string | null>, options: { status?: number; down?: boolean } = {}) {
  const asked: string[][] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (options.down) throw new TypeError("fetch failed");
    expect(url).toBe(`${ADMIN}${TEAM_ROSTER_ADMIN_PATH}`);
    const headers = init.headers as Record<string, string>, body = String(init.body);
    expect(headers["x-omb-cloud-signature"]).toBe(`v1=${teamRosterSignature(SECRET, "cm-home", headers["x-omb-cloud-timestamp"]!, headers["x-omb-cloud-nonce"]!, body)}`);
    const emails = (JSON.parse(body) as { emails: string[] }).emails;
    asked.push(emails);
    if (options.status) return Response.json({ error: "no" }, { status: options.status });
    return Response.json({ members: Object.fromEntries(emails.map((email) => [email, roster[email] ?? null])) });
  }) as unknown as typeof fetch;
  const roster_ = startTeamRoster({ machineId: "cm-home", adminOrigin: ADMIN, secret: SECRET, sessions: registry, fetchImpl, now: () => clock,
    setTimer: () => ({}), clearTimer: () => {} });
  return { check: roster_.check, asked };
}

describe("a Team Cloud's roster check", () => {
  it("signs as openmaus-cloud's server/cloud-team-roster.ts does", () => {
    // The same vector is pinned in openmaus-cloud tests/cloud-team-join.test.ts.
    expect(teamRosterSignature(SECRET, "cm-test-home", "1792670400", "nonce-nonce-nonce-1", '{"v":1,"emails":["ada@acme.test"]}')).toBe("WvlpjOna5b6fkOkqkNZgLdv0c913uLp8ufS_2gFEI3Y");
  });

  it("keeps a member's browser and phone signed in while they use them, with no desktop pairing again, and across a restart", async () => {
    const browser = browserSession(), phone = phoneSession(browser);
    const started = clock;
    const { check, asked } = admin({ [ADA.email]: "member" });
    // Used through the first hour: each check keeps both another hour from their last use.
    for (let minute = 5; minute <= 55; minute += 5) {
      clock = started + minute * MINUTE;
      registry.authenticate(browser); registry.authenticate(phone);
      await check();
    }
    expect(asked.every((emails) => emails.length === 1 && emails[0] === ADA.email)).toBe(true);
    expect(registry.authenticate(browser)?.expiresAt).toBeGreaterThan(started + HOUR);
    registry.close();
    registry = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
    clock = started + HOUR + 10 * MINUTE;
    expect(registry.authenticate(browser), "past the first hour, kept by the Admin's word").not.toBeNull();
    expect(registry.authenticate(phone)).not.toBeNull();
  });

  it("a phone code made from a browser the Admin kept signed in past its first hour opens a phone that stays signed in", async () => {
    const browser = browserSession(), started = clock;
    const { check } = admin({ [ADA.email]: "member" });
    for (let minute = 30; minute <= 120; minute += 30) {
      clock = started + minute * MINUTE;
      registry.authenticate(browser);
      await check();
    }
    const phone = phoneSession(browser);
    expect(registry.authenticate(phone), "the phone's first request after pairing").not.toBeNull();
    clock += 30 * MINUTE;
    expect(registry.authenticate(phone), "within the hour of the Admin's last check").not.toBeNull();
    clock += 31 * MINUTE;
    expect(registry.authenticate(phone), "past the hour, with no check since").toBeNull();
  });

  it("one person, two sessions, one left idle (a shared computer): the idle one ends within the hour of its last use, the one in use is kept", async () => {
    const idle = browserSession(), active = browserSession();
    const opened = clock;
    const { check } = admin({ [ADA.email]: "member" });
    for (let minute = 5; minute <= 120; minute += 5) {
      clock = opened + minute * MINUTE;
      registry.authenticate(active);
      await check();
    }
    clock = opened + HOUR;
    expect(registry.authenticate(idle), "never used after it opened: it ends at its hour").toBeNull();
    clock = opened + 2 * HOUR;
    expect(registry.authenticate(active)).not.toBeNull();
    // The active one, left alone now: it too ends within the hour of its last use.
    const lastUse = clock;
    for (let minute = 5; minute <= 65; minute += 5) { clock = lastUse + minute * MINUTE; await check(); }
    expect(registry.authenticate(active)).toBeNull();
  });

  it("asks nothing about a session nobody used in the last hour, and lets it end", async () => {
    const browser = browserSession();
    const { check, asked } = admin({ [ADA.email]: "member" });
    // Used once, then kept by the checks while that use is within the hour; never past an hour from it.
    clock += 2 * MINUTE;
    registry.authenticate(browser);
    const used = clock;
    clock = used + 30 * MINUTE;
    await check();
    expect(asked).toEqual([[ADA.email]]);
    const end = registry.list()[0]!.expiresAt;
    expect(end).toBeLessThanOrEqual(used + HOUR);
    asked.length = 0;
    clock = used + HOUR + 1;
    await check();
    expect(asked, "its last use is over an hour ago: not asked about").toEqual([]);
    expect(registry.list()).toEqual([]);
  });

  it("signs someone out at the next check when the Admin no longer lists them, ends sessions at a role they no longer have, and never upgrades one", async () => {
    const ada = browserSession(), ben = browserSession({ email: "ben@acme.test", role: "admin" }), cleo = browserSession({ email: "cleo@acme.test", role: "member" });
    const { check } = admin({ [ADA.email]: null, "ben@acme.test": "member", "cleo@acme.test": "admin" });
    clock += 5 * MINUTE;
    registry.authenticate(ada); registry.authenticate(ben); registry.authenticate(cleo);
    await check();
    expect(registry.authenticate(ada), "removed: out at the first check, not when the session nears its end").toBeNull();
    expect(registry.authenticate(ben), "an Admin made a User: their admin session ends").toBeNull();
    expect(registry.authenticate(cleo), "a User made an Admin: the member session ends rather than gaining admin").toBeNull();
    expect(registry.list().some((session) => session.scopes.includes("admin"))).toBe(false);
  });

  it("never keeps a script's token or a move-in sign-in alive", async () => {
    const issued = registry.issueMoveIn({ label: "Moving a bot in", email: ADA.email, teamRole: "member", bot: "bot-1" });
    const before = registry.list().find((session) => session.id === issued.session.id)!.expiresAt;
    const { check, asked } = admin({ [ADA.email]: "member" });
    clock += 5 * MINUTE;
    registry.authenticate(issued.token);
    await check();
    expect(asked).toEqual([]);
    expect(registry.list().find((session) => session.id === issued.session.id)?.expiresAt).toBe(before);
  });

  it("no answer, a refusal or an older Admin changes nothing: sessions end within the hour, as before", async () => {
    for (const options of [{ down: true }, { status: 404 }, { status: 401 }, { status: 503 }]) {
      const browser = browserSession(), opened = clock;
      const { check } = admin({ [ADA.email]: "member" }, options);
      clock += 45 * MINUTE;
      registry.authenticate(browser);
      await check();
      expect(registry.authenticate(browser)?.expiresAt).toBe(opened + HOUR);
      clock = opened + HOUR;
      expect(registry.authenticate(browser)).toBeNull();
    }
  });

  it("cancels an oversized roster stream at the limit and reads JSON behind a UTF-8 BOM", async () => {
    const browser = browserSession(), started = clock;
    clock = started + 5 * MINUTE;
    registry.authenticate(browser);

    const logs: string[] = [];
    let chunkedCancelled = false;
    let pulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(32 * 1024).fill(0x61));
        if (pulled >= 10) controller.close();
      },
      cancel() { chunkedCancelled = true; },
    });
    const checkChunked = startTeamRoster({
      machineId: "cm-home", adminOrigin: ADMIN, secret: SECRET, sessions: registry,
      now: () => clock, log: (line) => logs.push(line), setTimer: () => ({}), clearTimer: () => {},
      fetchImpl: (async () => new Response(hugeStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
    });
    await checkChunked.check();
    expect(chunkedCancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
    expect(logs).toContain("team roster: the Admin's answer can't be read");
    expect(registry.authenticate(browser)?.expiresAt).toBe(started + HOUR);

    clock = started + 30 * MINUTE;
    registry.authenticate(browser);
    const jsonBytes = new TextEncoder().encode(JSON.stringify({ members: { [ADA.email]: "member" } }));
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...jsonBytes]);
    const checkBom = startTeamRoster({
      machineId: "cm-home", adminOrigin: ADMIN, secret: SECRET, sessions: registry,
      now: () => clock, log: (line) => logs.push(line), setTimer: () => ({}), clearTimer: () => {},
      fetchImpl: (async () => new Response(bomBytes, {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
    });
    await checkBom.check();
    expect(registry.authenticate(browser)?.expiresAt).toBe(started + 30 * MINUTE + HOUR);
  });
});

describe("why a session ended", () => {
  it("remembers, by digest, the sessions of someone no longer in the team; a role change or an ended session is no such thing", async () => {
    const ada = browserSession(), ben = browserSession({ email: "ben@acme.test", role: "admin" });
    registry.revokeMember(ADA.email);
    registry.revokeMember("ben@acme.test", "member");
    expect(registry.leftTeam(ada)).toBe(true);
    expect(registry.leftTeam(ben)).toBe(false);
    expect(registry.leftTeam("omb_sess_" + "y".repeat(43))).toBe(false);
    clock += 25 * HOUR;
    expect(registry.leftTeam(ada), "said for a day").toBe(false);
  });
});
