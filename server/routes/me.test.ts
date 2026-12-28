import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCloudTeamHost } from "../host/cloud-team-host.ts";
import { createPersonNames, selfHostedMember } from "../host/person-names.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { ABOUT_ME_MAX } from "../people-about.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { callRoute } from "./call-route.ts";
import { createMeRoutes, type MeRouteDeps } from "./me.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

const session = (id: string, email?: string): SessionRecord => ({ id, tokenHash: "0".repeat(64), label: "Chrome on Mac", scopes: ["client"], createdAt: 0, lastSeenAt: 0, expiresAt: 1, ...(email ? { email } : {}) });
const signedIn = (record: SessionRecord): RequestAuth => ({ kind: "session", session: record, via: "bearer", scopes: record.scopes });
const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function selfHosted(names: MeRouteDeps["names"], own?: MeRouteDeps["own"]) {
  const changed = vi.fn();
  const routes = createMeRoutes({
    team: null, session: (auth) => (auth.kind === "session" ? auth.session : null), changed, names, ...(own ? { own } : {}),
    welcome: { read: () => { throw new Error("no welcome off a team"); }, save: () => { throw new Error("no welcome off a team"); } },
    profile: () => { throw new Error("no member profile off a team"); }, save: () => { throw new Error("no member profile off a team"); },
    seed: () => { throw new Error("no member profile off a team"); }, seeded: () => [],
  });
  return { routes, changed };
}

describe("/api/me on a self-hosted server", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-me-route-")); dirs.push(dir);
    const store = createPersonNames(dir);
    return selfHosted({ store, shownAs: (record) => store.of(record) ?? record.email ?? record.label }).routes;
  };

  it("lets each signed-in person read and set the name they go by, and clear it again", async () => {
    const routes = setup();
    const grace = signedIn(session("s1", "grace@example.test"));
    expect(await callRoute(routes, { method: "GET", path: "/api/me", auth: grace })).toEqual({ status: 200, body: { displayName: "", shownAs: "grace@example.test" } });
    expect(await callRoute(routes, { method: "PUT", path: "/api/me", auth: grace, body: { displayName: "  Grace Hopper " } })).toEqual({ status: 200, body: { displayName: "Grace Hopper", shownAs: "Grace Hopper" } });
    const device = signedIn(session("s2"));
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: device })).body).toEqual({ displayName: "", shownAs: "Chrome on Mac" });
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: signedIn(session("s3", "grace@example.test")) })).body.displayName).toBe("Grace Hopper");
    expect(await callRoute(routes, { method: "PUT", path: "/api/me", auth: grace, body: { displayName: "" } })).toEqual({ status: 200, body: { displayName: "", shownAs: "grace@example.test" } });
  });

  it("refuses a name that is too long, holds a control character, or is not text", async () => {
    const routes = setup();
    const grace = signedIn(session("s1", "grace@example.test"));
    for (const displayName of ["x".repeat(61), "Grace\u0007", "Grace\nHopper"]) {
      expect(await callRoute(routes, { method: "PUT", path: "/api/me", auth: grace, body: { displayName } })).toMatchObject({ status: 400, body: { error: expect.stringContaining("60 characters") } });
    }
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: grace, body: { displayName: 7 } })).status).toBe(400);
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: grace, body: {} })).status).toBe(400);
    expect((await callRoute(routes, { method: "DELETE", path: "/api/me", auth: grace })).status).toBe(405);
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: grace })).body.displayName).toBe("");
  });

  it("has nothing for the owner's own computer, which goes by the profile, nor any welcome off a team", async () => {
    const routes = setup();
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: owner })).status).toBe(404);
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: owner, body: { displayName: "Ada" } })).status).toBe(404);
    expect((await callRoute(routes, { method: "PUT", path: "/api/me/welcome", auth: signedIn(session("s1")), body: { welcomed: true } })).status).toBe(404);
  });

  it("answers 404 where no names are kept, such as a Cloud home", async () => {
    const { routes } = selfHosted(null);
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: signedIn(session("s1")) })).status).toBe(404);
  });
});

describe("/api/me for a member of a self-hosted server", () => {
  const OWNER = "boss@example.test";
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-me-route-own-")); dirs.push(dir);
    const store = createPersonNames(dir);
    const host = createCloudTeamHost({
      team: null, dataDir: dir, store: { groupByThread: () => undefined }, starters: new Map(), markers: new Set(["nobody"]),
      selfHosted: { member: (record) => selfHostedMember(record, OWNER), name: (person) => store.byKey(person) ?? undefined, ownerKey: () => personKey({ id: "", email: OWNER }), ownDevice: () => false, turnWindow: () => null },
    });
    const { routes, changed } = selfHosted({ store, shownAs: (record) => store.of(record) ?? record.email ?? record.label },
      { read: (record) => host.ownProfile(record), save: (record, patch) => host.saveOwnProfile(record, patch) });
    return { routes, changed, host };
  };
  const joSession = session("s-jo", "jo@example.test"), bossSession = session("s-boss", OWNER);
  const jo = signedIn(joSession), boss = signedIn(bossSession);

  it("reads and saves their own name, About me and picture, and the owner's profile is left alone", async () => {
    const { routes, changed, host } = setup();
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: jo })).body)
      .toEqual({ displayName: "", shownAs: "jo@example.test", name: "", email: "jo@example.test", aboutMe: "" });
    const saved = await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo,
      body: { name: " Jo ", aboutMe: "I keep bees on the roof.", avatarUrl: "/api/attachments/jo.png" } });
    expect(saved).toEqual({ status: 200, body: { displayName: "Jo", shownAs: "Jo", name: "Jo", email: "jo@example.test", aboutMe: "I keep bees on the roof.", avatarUrl: "/api/attachments/jo.png" } });
    expect(changed).toHaveBeenCalled();
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: jo })).body.aboutMe).toBe("I keep bees on the roof.");
    expect(host.ownProfile(bossSession), "the owner has no profile of their own here").toBeNull();
  });

  it("answers the owner with the name they go by and nothing more, so their one profile stays where it is", async () => {
    const { routes } = setup();
    expect(await callRoute(routes, { method: "GET", path: "/api/me", auth: boss })).toEqual({ status: 200, body: { displayName: "", shownAs: OWNER } });
    expect(await callRoute(routes, { method: "PUT", path: "/api/me", auth: boss, body: { displayName: "Boss" } }))
      .toEqual({ status: 200, body: { displayName: "Boss", shownAs: "Boss" } });
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: boss, body: { aboutMe: "not here" } })), "only the name the owner goes by")
      .toMatchObject({ status: 400 });
  });

  it("keeps the limits on About me, the picture and the name", async () => {
    const { routes } = setup();
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { aboutMe: "x".repeat(8_001) } })))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("4000 characters") } });
    // The writer keeps ABOUT_ME_MAX characters, so the guard refuses more rather than letting them be cut on the way to disk.
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { aboutMe: "x".repeat(ABOUT_ME_MAX + 1) } })))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("4000 characters") } });
    const full = await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { aboutMe: `\r\n${"x".repeat(ABOUT_ME_MAX)}\r\n` } });
    expect(full, "4,000 characters stay valid, and the space around them is not counted").toMatchObject({ status: 200 });
    expect(full.body.aboutMe).toBe("x".repeat(ABOUT_ME_MAX));
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { avatarUrl: "https://evil.test/x.png" } })))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("uploaded here") } });
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { aboutMe: 7 } })).status).toBe(400);
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: {} })).status).toBe(400);
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { name: "x".repeat(61) } })))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("60 characters") } });
  });

  it("writes nothing when one field is refused, so a bad picture leaves no changed name behind", async () => {
    const { routes } = setup();
    await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { name: "Jo", aboutMe: "Jo's own." } });
    const refused = await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { name: "Josephine", avatarUrl: "https://evil.test/x.png" } });
    expect(refused).toMatchObject({ status: 400, body: { error: expect.stringContaining("uploaded here") } });
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: jo })).body)
      .toMatchObject({ name: "Jo", displayName: "Jo", aboutMe: "Jo's own." });
    for (const aboutMe of ["x".repeat(8_001), "x".repeat(ABOUT_ME_MAX + 1)]) {
      const tooLong = await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { name: "Josephine", aboutMe } });
      expect(tooLong.status).toBe(400);
      expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: jo })).body).toMatchObject({ name: "Jo", aboutMe: "Jo's own." });
    }
  });

  it("gives one member nothing of another's", async () => {
    const { routes } = setup();
    await callRoute(routes, { method: "PUT", path: "/api/me", auth: jo, body: { aboutMe: "Jo's own." } });
    const ray = signedIn(session("s-ray", "ray@example.test"));
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: ray })).body).toMatchObject({ aboutMe: "", email: "ray@example.test" });
  });
});

describe("/api/me on a Team Cloud", () => {
  const team = { id: "team-acme-1", name: "Acme" };
  const NO_WELCOME = { invitedBy: null, welcomedAt: null, hints: [] };
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-me-route-team-")); dirs.push(dir);
    const host = createCloudTeamHost({ team, dataDir: dir, store: { groupByThread: () => undefined }, starters: new Map(), markers: new Set(["nobody"]) });
    return createMeRoutes({
      team: team as MeRouteDeps["team"], session: (auth) => (auth.kind === "session" ? auth.session : null), changed: vi.fn(), names: null,
      welcome: { read: () => NO_WELCOME, save: () => NO_WELCOME },
      profile: (record) => host.memberProfile(record), save: (record, patch) => host.saveMemberProfile(record, patch),
      seed: (record, offer) => host.seedMemberProfile(record, offer), seeded: (record) => host.seededFields(record),
    });
  };

  it("holds About you to the length it is kept at, and keeps 4,000 characters", async () => {
    const routes = setup();
    const ada = signedIn(session("s-ada", "ada@example.test"));
    expect((await callRoute(routes, { method: "PUT", path: "/api/me", auth: ada, body: { aboutMe: "x".repeat(ABOUT_ME_MAX + 1) } })))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("4000 characters") } });
    expect((await callRoute(routes, { method: "GET", path: "/api/me", auth: ada })).body.aboutMe, "and nothing was written").toBe("");
    const full = await callRoute(routes, { method: "PUT", path: "/api/me", auth: ada, body: { aboutMe: `\r\n${"x".repeat(ABOUT_ME_MAX)}\r\n` } });
    expect(full).toMatchObject({ status: 200 });
    expect(full.body.aboutMe).toBe("x".repeat(ABOUT_ME_MAX));
  });
});
