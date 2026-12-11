import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { layerId, memberAudience, roomAudience } from "../audience.ts";
import { personKey } from "../person-key.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createCloudTeamHost } from "./cloud-team-host.ts";
import { ABOUT_ME_MAX } from "../people-about.ts";
import { selfHostedMember } from "./person-names.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

function host(team: { id: string; name: string } | null) {
  const starters = new Map([["ada-chat", "p_ada"], ["cleo-chat", "p_cleo"], ["main-chat", "nobody"]]);
  return createCloudTeamHost({
    team, dataDir: mkdtempSync(join(tmpdir(), "omb-team-host-")),
    store: { groupByThread: (threadId) => (threadId === "room-chat" ? { id: "launch" } : undefined) },
    starters, markers: new Set(["nobody"]),
  });
}

describe("whose browser a conversation uses", () => {
  it("on a Team Cloud: the member's for her private chat, the group chat's, the team's for the bot's main chat", () => {
    const team = host({ id: "team-acme-1", name: "Acme" });
    expect(team.browserAudience("ada-chat")).toBe("member:p_ada");
    expect(team.browserAudience("cleo-chat")).toBe("member:p_cleo");
    expect(team.browserAudience("room-chat")).toBe("room:launch");
    expect(team.browserAudience("main-chat")).toBe("team");
  });

  it("elsewhere: always the bot's own, whoever opened the conversation", () => {
    const mine = host(null);
    for (const thread of ["ada-chat", "room-chat", "main-chat"]) expect(mine.browserAudience(thread)).toBe("team");
    expect(mine.viewerBrowserAudience({ threadId: "cleo-chat", sees: () => false, person: "p_ada" })).toBe("team");
  });
});

describe("whose browser a person's live view shows", () => {
  const team = host({ id: "team-acme-1", name: "Acme" });
  const sees = (visible: string[]) => (threadId: string) => visible.includes(threadId);

  it("the conversation's they look at, when they may read it; none for one hidden from them", () => {
    expect(team.viewerBrowserAudience({ threadId: "ada-chat", sees: sees(["ada-chat"]), person: "p_ada" })).toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: "ada-chat", sees: sees(["ada-chat", "cleo-chat"]), person: "p_ben" }), "an admin reading Ada's chat sees Ada's browser").toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: "cleo-chat", sees: sees(["ada-chat"]), person: "p_ada" })).toBeNull();
    expect(team.viewerBrowserAudience({ threadId: "room-chat", sees: sees(["room-chat"]), person: "p_cleo" })).toBe("room:launch");
  });

  it("their own with no conversation named (the phone's view), and the team's for a session that names no person", () => {
    expect(team.viewerBrowserAudience({ threadId: null, sees: () => false, person: "p_ada" })).toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: null, sees: () => true, person: null })).toBe("team");
  });
});

describe("a member of a self-hosted server keeps a profile of their own", () => {
  const OWNER = "boss@example.test";
  const JO = { id: "s-jo", email: "jo@example.test" };
  const RAY = { id: "s-ray", email: "ray@example.test" };
  const DEVICE = { id: "s-phone" };
  const BOSS = { id: "s-boss", email: "Boss@Example.TEST" };
  const joKey = personKey(JO);

  function selfHosted(names = new Map<string, string>()) {
    const dir = mkdtempSync(join(tmpdir(), "omb-self-hosted-profile-")); dirs.push(dir);
    const starters = new Map([["jo-chat", joKey], ["ray-chat", personKey(RAY)], ["boss-chat", personKey(BOSS)], ["room-chat", joKey], ["nobody-chat", "nobody"], ["device-chat", personKey(DEVICE)]]);
    return createCloudTeamHost({
      team: null, dataDir: dir,
      store: { groupByThread: (threadId) => (threadId === "room-chat" ? { id: "launch" } : undefined) },
      starters, markers: new Set(["nobody"]),
      selfHosted: { member: (session) => selfHostedMember(session, OWNER), name: (person) => names.get(person), ownerKey: () => personKey({ id: "", email: OWNER }), ownDevice: (person) => person === personKey(DEVICE), turnWindow: () => null },
    });
  }

  it("tells a member from the owner, an invited admin included, and a paired device is the owner's", () => {
    const host = selfHosted();
    expect(host.hasOwnProfile(JO)).toBe(true);
    expect(host.hasOwnProfile(RAY), "an admin-scoped invited person is still a member for their profile").toBe(true);
    expect(host.hasOwnProfile(BOSS), "the address the server profile names").toBe(false);
    expect(host.hasOwnProfile(DEVICE), "a device paired with a code and no address").toBe(false);
  });

  it("saves and reads back a member's own About me and picture, and answers the owner with none", () => {
    const names = new Map([[joKey, "Jo"]]);
    const host = selfHosted(names);
    expect(host.ownProfile(JO)).toEqual({ name: "Jo", email: JO.email, aboutMe: "" });
    const saved = host.saveOwnProfile(JO, { aboutMe: "I keep bees on the roof.", avatarUrl: "/api/attachments/jo.png" });
    expect(saved).toEqual({ name: "Jo", email: JO.email, aboutMe: "I keep bees on the roof.", avatarUrl: "/api/attachments/jo.png" });
    expect(host.ownProfile(JO)).toEqual(saved);
    expect(host.ownProfile(BOSS), "the owner keeps the server's one profile").toBeNull();
    expect(host.saveOwnProfile(BOSS, { aboutMe: "not mine to save" })).toBeNull();
    expect(host.ownProfile(DEVICE)).toBeNull();
    expect(host.saveOwnProfile(DEVICE, { avatarUrl: "/api/attachments/phone.png" })).toBeNull();
  });

  it("keeps each member's own apart, and an admin-scoped member's save leaves the others alone", () => {
    const host = selfHosted(new Map([[joKey, "Jo"], [personKey(RAY), "Ray"]]));
    host.saveOwnProfile(JO, { aboutMe: "Jo's own." });
    host.saveOwnProfile(RAY, { aboutMe: "Ray's own." });
    expect(host.ownProfile(JO)!.aboutMe).toBe("Jo's own.");
    expect(host.ownProfile(RAY)!.aboutMe).toBe("Ray's own.");
  });

  it("gives a bot the member's About me in their own conversation, and the server's everywhere else", () => {
    const server = { aboutMe: "The owner's own notes.", name: "Boss" };
    const host = selfHosted(new Map([[joKey, "Jo"]]));
    host.saveOwnProfile(JO, { aboutMe: "I keep bees on the roof." });
    expect(host.profileFor("jo-chat", server)).toEqual({ aboutMe: "I keep bees on the roof.", person: "Jo" });
    expect(host.profileFor("boss-chat", server), "the owner's own conversation").toBe(server);
    expect(host.profileFor("room-chat", server), "a room keeps the server's profile").toBe(server);
    expect(host.profileFor("nobody-chat", server), "a conversation a marker opened").toBe(server);
    expect(host.profileFor("never-seen", server), "no recorded starter").toBe(server);
    expect(host.profileFor("ray-chat", server), "a member who has saved nothing yet is told their own empty one, never the owner's").toEqual({ aboutMe: "" });
  });

  it("refuses a fact that would not fit a member's own About me, rather than cutting it on the way to disk", () => {
    const host = selfHosted();
    const nearlyFull = "x".repeat(ABOUT_ME_MAX - 10);
    host.saveOwnProfile(JO, { aboutMe: nearlyFull });
    const layer = layerId("scout", memberAudience(joKey));
    expect(host.learnAbout(layer, (current) => ({ next: `${current}\n- a line that does not fit`, count: 1 })),
      "full: nothing was kept, and the owner's About me is not theirs to fall back on").toBe("full");
    expect(host.ownProfile(JO)!.aboutMe, "their own is left exactly as it was").toBe(nearlyFull);
    expect(host.learnAbout(layer, () => ({ next: "- a short line", count: 1 })), "a fact that fits still lands").toBe(1);
    expect(host.ownProfile(JO)!.aboutMe).toBe("- a short line");
  });

  it("gives a bot the server's profile on the owner's own paired device, which signs in with no address", () => {
    const server = { aboutMe: "The owner's own notes.", name: "Boss" };
    const host = selfHosted();
    expect(host.selfHostedThreadPerson("device-chat")).toBeNull();
    expect(host.profileFor("device-chat", server)).toBe(server);
    expect(host.learnAbout(layerId("scout", memberAudience(personKey(DEVICE))), () => ({ next: "the owner's own", count: 1 })),
      "null sends the fact to the server's one About me").toBeNull();
  });

  it("gives a bot the member's About me with no name when they chose none", () => {
    const host = selfHosted();
    host.saveOwnProfile(JO, { aboutMe: "I keep bees on the roof." });
    expect(host.profileFor("jo-chat", { aboutMe: "The owner's." })).toEqual({ aboutMe: "I keep bees on the roof." });
  });

  it("writes a fact learned in a member's own layer to their About me, and declines every other layer", () => {
    const host = selfHosted();
    host.saveOwnProfile(JO, { aboutMe: "Line one." });
    expect(host.learnAbout(layerId("scout", memberAudience(joKey)), (current) => ({ next: `${current}\nLine two.`, count: 1 }))).toBe(1);
    expect(host.ownProfile(JO)!.aboutMe).toBe("Line one.\nLine two.");
    for (const layer of ["scout", layerId("scout", roomAudience("launch"))]) {
      expect(host.learnAbout(layer, () => ({ next: "stolen", count: 1 })), "null sends the fact to the server's one About me").toBeNull();
    }
    // Another member's layer is theirs, not the server's and not this member's.
    expect(host.learnAbout(layerId("scout", memberAudience(personKey(RAY))), () => ({ next: "Ray's own.", count: 1 }))).toBe(1);
    expect(host.ownProfile(RAY)!.aboutMe).toBe("Ray's own.");
    expect(host.ownProfile(JO)!.aboutMe, "unchanged by the declined layers and by the other member's").toBe("Line one.\nLine two.");
  });

  it("asks who the owner is rather than inferring it, so a record left behind cannot reclassify a conversation", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-owner-moved-")); dirs.push(dir);
    // The address the server's profile names, read afresh on every answer: the owner may type one in later, or move it.
    let owner = OWNER;
    const host = createCloudTeamHost({
      team: null, dataDir: dir,
      store: { groupByThread: () => undefined },
      starters: new Map([["jo-chat", joKey], ["boss-chat", personKey(BOSS)]]),
      markers: new Set(["nobody"]),
      selfHosted: { member: (session) => selfHostedMember(session, owner), name: () => undefined, ownerKey: () => personKey({ id: "", email: owner }), ownDevice: () => false, turnWindow: () => null },
    });
    const server = { aboutMe: "The owner's own notes." };
    host.saveOwnProfile(JO, { aboutMe: "Jo's own." });
    expect(host.profileFor("jo-chat", server), "a member while the profile names the owner").toEqual({ aboutMe: "Jo's own." });

    // The address moves to Jo. Jo's record is still on disk, and nothing ever deletes it.
    owner = JO.email;
    expect(host.profileFor("jo-chat", server), "now the owner's own conversation, so the server's one profile").toBe(server);
    expect(host.selfHostedThreadPerson("jo-chat")).toBeNull();
    expect(host.learnAbout(layerId("scout", memberAudience(joKey)), () => ({ next: "stolen", count: 1 })), "and their layer takes no fact of its own").toBeNull();
    expect(host.profileFor("boss-chat", server), "the person the profile no longer names is now a member, so their own empty one, never the server's").toEqual({ aboutMe: "" });
  });

  it("the layer a member's forget asks for is the one their facts were learned into", () => {
    const host = selfHosted();
    host.saveOwnProfile(JO, { aboutMe: "Line one." });
    // One conversation is what a single turn's forget hands in; it must resolve the same way a learned fact did.
    expect(host.aboutMeLayer("scout", ["jo-chat"])).toBe(layerId("scout", memberAudience(joKey)));
    expect(host.aboutMeLayer("scout", ["boss-chat"]), "the owner's own: the server's one About me").toBe("scout");
    expect(host.aboutMeLayer("scout", ["room-chat"]), "a room: the server's one About me").toBe("scout");
  });

  it("tells a bot a member's own About me on their very first turn, before any record of them exists", () => {
    // Nothing writes a per-person record until a member's own session reads or saves a profile, and a member can hold a
    // token and open a conversation without ever doing that. The owner's About me must not be the stand-in meanwhile.
    const host = selfHosted(new Map([[joKey, "Jo"]]));
    const server = { aboutMe: "OWNER-ONLY: the owner lives in Kuala Lumpur.", name: "Boss" };
    expect(host.profileFor("jo-chat", server)).toEqual({ aboutMe: "", person: "Jo" });
    expect(host.selfHostedThreadPerson("jo-chat")).toBe(joKey);
    // And a fact their first turn states goes to them, not into the owner's one About me.
    expect(host.aboutMeLayer("scout", ["jo-chat"])).toBe(layerId("scout", memberAudience(joKey)));
    expect(host.learnAbout(layerId("scout", memberAudience(joKey)), () => ({ next: "Jo keeps bees.", count: 1 }))).toBe(1);
    expect(host.ownProfile(JO)!.aboutMe).toBe("Jo keeps bees.");
    expect(host.profileFor("boss-chat", server), "and the owner's own is untouched by any of it").toBe(server);
  });

  it("keeps every conversation and memory layer the server's while its profile names no address", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-no-owner-")); dirs.push(dir);
    const server = { aboutMe: "OWNER-ONLY: the owner lives in Kuala Lumpur." };
    const host = createCloudTeamHost({
      team: null, dataDir: dir, store: { groupByThread: () => undefined },
      starters: new Map([["jo-chat", joKey]]), markers: new Set(["nobody"]),
      selfHosted: { member: (session) => selfHostedMember(session, undefined), name: () => undefined, ownerKey: () => null, ownDevice: () => false, turnWindow: () => null },
    });
    expect(host.hasOwnProfile(JO), "nobody is a member with no address in the server's profile").toBe(false);
    expect(host.selfHostedThreadPerson("jo-chat"), "so an email session's conversation is the server's, not a member's").toBeNull();
    expect(host.profileFor("jo-chat", server)).toBe(server);
    expect(host.aboutMeLayer("scout", ["jo-chat"])).toBe("scout");
    expect(host.learnAbout(layerId("scout", memberAudience(joKey)), () => ({ next: "Jo keeps bees.", count: 1 })),
      "null sends the fact to the server's one About me").toBeNull();
  });

  it("records a device of the server's own before the profile names an address, so a later address keeps it", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-device-before-owner-")); dirs.push(dir);
    // The record, as host/person-names.ts keeps it: a key seen with a live no-email session, kept after it is revoked.
    const recorded = new Set<string>();
    let live = [personKey(DEVICE)];
    let owner: string | undefined;
    const host = createCloudTeamHost({
      team: null, dataDir: dir, store: { groupByThread: () => undefined },
      starters: new Map([["device-chat", personKey(DEVICE)]]), markers: new Set(["nobody"]),
      selfHosted: {
        member: (session) => selfHostedMember(session, owner), name: () => undefined,
        ownerKey: () => (owner ? personKey({ id: "", email: owner }) : null),
        ownDevice: (person) => {
          if (recorded.has(person)) return true;
          if (!live.includes(person)) return false;
          recorded.add(person);
          return true;
        },
        turnWindow: () => null,
      },
    });
    const server = { aboutMe: "The owner's own notes." };
    expect(host.selfHostedThreadPerson("device-chat"), "nobody is a member yet, so the conversation is the server's").toBeNull();
    expect(recorded.has(personKey(DEVICE)), "and the device was recorded all the same").toBe(true);
    // The session is revoked, and only then does the owner type their address into the profile.
    live = [];
    owner = OWNER;
    expect(host.selfHostedThreadPerson("device-chat"), "still the server's own, not a member's").toBeNull();
    expect(host.profileFor("device-chat", server)).toBe(server);
  });

  it("changes nothing on a server that keeps no per-person profiles", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-plain-")); dirs.push(dir);
    const plain = createCloudTeamHost({
      team: null, dataDir: dir, store: { groupByThread: () => undefined },
      starters: new Map([["jo-chat", joKey]]), markers: new Set(["nobody"]),
    });
    const server = { aboutMe: "The owner's own notes." };
    expect(plain.hasOwnProfile(JO)).toBe(false);
    expect(plain.ownProfile(JO)).toBeNull();
    expect(plain.profileFor("jo-chat", server)).toBe(server);
    expect(plain.selfHostedThreadPerson("jo-chat")).toBeNull();
    expect(plain.learnAbout(layerId("scout", memberAudience(joKey)), () => ({ next: "x", count: 1 }))).toBeNull();
  });

  it("on a Team Cloud nothing here answers, and learnAbout still counts 0 for a layer that is nobody's", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-team-")); dirs.push(dir);
    const team = createCloudTeamHost({
      team: { id: "team-acme-1", name: "Acme" }, dataDir: dir, store: { groupByThread: () => undefined },
      starters: new Map([["jo-chat", joKey]]), markers: new Set(["nobody"]),
      selfHosted: { member: () => true, name: () => "Jo", ownerKey: () => null, ownDevice: () => false, turnWindow: () => null },
    });
    expect(team.hasOwnProfile(JO)).toBe(false);
    expect(team.ownProfile(JO)).toBeNull();
    expect(team.saveOwnProfile(JO, { aboutMe: "x" })).toBeNull();
    expect(team.selfHostedThreadPerson("jo-chat")).toBeNull();
    expect(team.learnAbout("scout", () => ({ next: "x", count: 1 })), "a team keeps 0, so the server profile never takes a team layer's facts").toBe(0);
  });
});

describe("the About me a fact noticed in a conversation belongs to", () => {
  const OWNER = "boss@example.test";
  const JO = { id: "s-jo", email: "jo@example.test" };
  const RAY = { id: "s-ray", email: "ray@example.test" };
  const joKey = personKey(JO), rayKey = personKey(RAY);

  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-about-me-layer-")); dirs.push(dir);
    const host = createCloudTeamHost({
      team: null, dataDir: dir,
      store: { groupByThread: (threadId) => (threadId === "room-chat" ? { id: "launch" } : undefined) },
      starters: new Map([["jo-chat", joKey], ["jo-errand", joKey], ["ray-chat", rayKey], ["boss-chat", personKey({ id: "", email: OWNER })], ["room-chat", joKey]]),
      markers: new Set(["nobody"]),
      selfHosted: { member: (session) => selfHostedMember(session, OWNER), name: () => undefined, ownerKey: () => personKey({ id: "", email: OWNER }), ownDevice: () => false, turnWindow: () => null },
    });
    host.saveOwnProfile(JO, { aboutMe: "" });
    host.saveOwnProfile(RAY, { aboutMe: "" });
    return host;
  };

  it("the member's own layer when every conversation it was stated in is theirs", () => {
    const host = setup();
    expect(host.aboutMeLayer("scout", ["jo-chat"])).toBe(`scout--member-${joKey}`);
    expect(host.aboutMeLayer("scout", ["jo-chat", "jo-errand"])).toBe(`scout--member-${joKey}`);
  });

  it("the bot's own id, so the server's one About me takes it, when no conversation is a member's", () => {
    const host = setup();
    expect(host.aboutMeLayer("scout", ["boss-chat"])).toBe("scout");
    expect(host.aboutMeLayer("scout", ["room-chat"]), "a room keeps the server's profile").toBe("scout");
    expect(host.aboutMeLayer("scout", ["never-seen"])).toBe("scout");
    expect(host.aboutMeLayer("scout", []), "no conversation named").toBe("scout");
    expect(host.aboutMeLayer("scout", undefined)).toBe("scout");
  });

  it("nobody's when it spans more than one person's conversations, rather than the wrong person's", () => {
    const host = setup();
    expect(host.aboutMeLayer("scout", ["jo-chat", "ray-chat"])).toBeNull();
    expect(host.aboutMeLayer("scout", ["jo-chat", "boss-chat"])).toBeNull();
    expect(host.aboutMeLayer("scout", ["jo-chat", "room-chat"])).toBeNull();
  });

  it("the layer it was handed on a server that keeps no per-person profiles, and on a team", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-about-me-layer-plain-")); dirs.push(dir);
    const plain = createCloudTeamHost({ team: null, dataDir: dir, store: { groupByThread: () => undefined }, starters: new Map([["jo-chat", joKey]]), markers: new Set() });
    expect(plain.aboutMeLayer("scout", ["jo-chat"])).toBe("scout");
    const teamDir = mkdtempSync(join(tmpdir(), "omb-about-me-layer-team-")); dirs.push(teamDir);
    const team = createCloudTeamHost({ team: { id: "team-acme-1", name: "Acme" }, dataDir: teamDir, store: { groupByThread: () => undefined }, starters: new Map([["jo-chat", joKey]]), markers: new Set() });
    expect(team.aboutMeLayer(`scout--member-${joKey}`, ["jo-chat"]), "on a team the layer is already the conversation's").toBe(`scout--member-${joKey}`);
  });
});

describe("whose About me a self-hosted turn gets, by the person it acts for", () => {
  const OWNER = "boss@example.test";
  const JO = { id: "s-jo", email: "jo@example.test" };
  const RAY = { id: "s-ray", email: "ray@example.test" };
  const joKey = personKey(JO), rayKey = personKey(RAY), ownerKey = personKey({ id: "", email: OWNER });
  const server = { aboutMe: "OWNER-ONLY: the owner keeps bees.", name: "Boss" };
  type Window = { unnamed: boolean; writers: ReadonlyArray<string | null> };

  function setup(windows = new Map<string, Window>(), team: { id: string; name: string } | null = null) {
    const dir = mkdtempSync(join(tmpdir(), "omb-profile-actor-")); dirs.push(dir);
    const host = createCloudTeamHost({
      team, dataDir: dir,
      store: { groupByThread: (threadId) => (threadId === "room-chat" ? { id: "launch" } : undefined) },
      starters: new Map([["jo-chat", joKey], ["boss-chat", ownerKey], ["room-chat", joKey]]),
      markers: new Set(["nobody"]),
      selfHosted: {
        member: (session) => selfHostedMember(session, OWNER), name: (person) => (person === joKey ? "Jo" : person === rayKey ? "Ray" : undefined),
        ownerKey: () => ownerKey, ownDevice: () => false, turnWindow: (threadId) => windows.get(threadId) ?? null,
      },
    });
    host.saveOwnProfile(JO, { aboutMe: "Jo keeps a cat." });
    host.saveOwnProfile(RAY, { aboutMe: "Ray cycles to work." });
    return host;
  }
  const turn = (actor: string | null) => ({ actor, generation: "g1" });

  it("the member writing in someone else's conversation gets their own, never the conversation's", () => {
    const host = setup();
    expect(host.profileFor("jo-chat", server, turn(rayKey))).toEqual({ aboutMe: "Ray cycles to work.", person: "Ray" });
    expect(host.profileFor("jo-chat", server, turn(joKey))).toEqual({ aboutMe: "Jo keeps a cat.", person: "Jo" });
  });

  it("the owner acting anywhere gets the server's one profile, and a member in the owner's gets their own", () => {
    const host = setup();
    expect(host.profileFor("jo-chat", server, turn(ownerKey))).toBe(server);
    expect(host.profileFor("boss-chat", server, turn(joKey))).toEqual({ aboutMe: "Jo keeps a cat.", person: "Jo" });
    expect(host.profileFor("boss-chat", server, turn("nobody")), "a marker acts for the server").toBe(server);
  });

  it("in a room each turn gets the profile of the person it acts for", () => {
    const host = setup();
    expect(host.profileFor("room-chat", server, turn(joKey))).toEqual({ aboutMe: "Jo keeps a cat.", person: "Jo" });
    expect(host.profileFor("room-chat", server, turn(ownerKey))).toBe(server);
  });

  it("the owner's own unnamed turn gets the server's profile, in a member's own conversation too", () => {
    const host = setup(new Map<string, Window>([
      ["boss-chat", { unnamed: true, writers: [null] }],
      ["jo-chat", { unnamed: true, writers: [] }],
    ]));
    expect(host.profileFor("boss-chat", server, turn(null))).toBe(server);
    expect(host.profileFor("jo-chat", server, turn(null)),
      "the turn is the server's own person's, so the conversation's member is not read into it").toBe(server);
  });

  it("acting for nobody: the one person of the window, and nobody's once a second person joined it", () => {
    const host = setup(new Map<string, Window>([
      ["joined-after", { unnamed: false, writers: [null, joKey] }],
      ["owner-only", { unnamed: false, writers: [null] }],
      ["jo-only", { unnamed: false, writers: [joKey] }],
      ["two-members", { unnamed: false, writers: [joKey, rayKey] }],
    ]));
    expect(host.profileFor("joined-after", server, turn(null)), "Jo's line joined after the owner's request").toEqual({ aboutMe: "" });
    expect(host.profileFor("two-members", server, turn(null))).toEqual({ aboutMe: "" });
    expect(host.profileFor("owner-only", server, turn(null))).toBe(server);
    expect(host.profileFor("jo-only", server, turn(null))).toEqual({ aboutMe: "Jo keeps a cat.", person: "Jo" });
  });

  it("a turn with no window of its own falls back to the conversation: a member's own is theirs, never the server's", () => {
    const host = setup();
    expect(host.profileFor("jo-chat", server, turn(null)), "a routine in a member's own conversation").toEqual({ aboutMe: "Jo keeps a cat.", person: "Jo" });
    expect(host.profileFor("boss-chat", server, turn(null)), "and in the owner's own").toBe(server);
    expect(host.profileFor("room-chat", server, turn(null)), "a room keeps the server's one profile").toBe(server);
    expect(host.profileFor("never-seen", server, turn(null)), "no recorded starter").toBe(server);
    const empty = setup(new Map<string, Window>([["jo-chat", { unnamed: false, writers: [] }]]));
    expect(empty.profileFor("jo-chat", server, turn(null)), "a window with no line of anyone's own is no window").toEqual({ aboutMe: "Jo keeps a cat.", person: "Jo" });
  });

  it("answers as before when no turn is named, and on a team the turn changes nothing", () => {
    const host = setup();
    expect(host.profileFor("jo-chat", server)).toEqual({ aboutMe: "Jo keeps a cat.", person: "Jo" });
    expect(host.profileFor("boss-chat", server)).toBe(server);
    const team = setup(new Map(), { id: "team-acme-1", name: "Acme" });
    expect(team.profileFor("jo-chat", server, turn(rayKey))).toEqual(team.profileFor("jo-chat", server));
    expect(team.profilePersonFor("jo-chat", turn(rayKey)), "a team never asks this of the self-hosted rule").toBe("server");
  });
});
