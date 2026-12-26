import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotAccessLevel } from "../../shared/bot-access.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createGroupMakers } from "./group-makers.ts";

type Session = Partial<(RequestAuth & { kind: "session" })["session"]>;
const signedIn = (email: string, session: Session = {}): RequestAuth => {
  const scopes = session.scopes ?? ["client"];
  return { kind: "session", via: "bearer", scopes: session.installation ? ["client"] : scopes, session: { id: email, email, scopes, teamRole: "member", ...session } } as RequestAuth;
};
const bob = signedIn("bob@acme.test"), cara = signedIn("cara@acme.test"), ada = signedIn("ada@acme.test", { scopes: ["admin", "client"], teamRole: "admin" });
const keyOf = (email: string) => personKey({ id: "", email });

const levels: Record<string, BotAccessLevel> = { scout: "chat", books: "edit", payroll: "view", maus: "edit" };
const bots: Record<string, { name: string; defaultBot?: { person: string } }> = {
  scout: { name: "Scout" }, books: { name: "Books" }, payroll: { name: "Payroll" }, hidden: { name: "Hidden" }, maus: { name: "MausBot", defaultBot: { person: "bob@acme.test" } },
};
const group = (extra: object = {}) => ({ id: "launch", memberIds: ["scout"], ...extra }) as { id: string; memberIds: string[]; dm?: boolean; defaultKind?: "team" | "department" };

let dir = "", ended: string[] = [], announced: string[][] = [];
const open = (held = group()) => createGroupMakers({
  dataDir: dir, bot: (id) => bots[id] as never, group: (id) => (id === held.id ? held : undefined), visibleFor: () => ({ level: (id) => levels[id] ?? "none" }),
  starter: (threadId) => (threadId === "opened-by-cara" ? keyOf("cara@acme.test") : undefined), sessionLive: (id) => !ended.includes(id), announce: (groupId, person) => announced.push([groupId, person]),
});
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-group-makers-")); ended = []; announced = []; });
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

describe("who made a group", () => {
  it("is the first person recorded, kept in a private file across a restart, and told to them alone", () => {
    const makers = open();
    makers.made(bob, group());
    makers.made(cara, group());
    expect(announced).toEqual([["launch", keyOf("bob@acme.test")]]);
    if (process.platform !== "win32") expect(statSync(join(dir, "group-makers.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, "group-makers.json"), "utf8")).not.toContain("bob@");
    const again = open();
    expect([again.manages(bob, group()), again.manages(cara, group())]).toEqual([true, false]);
    expect([again.managedBy(keyOf("bob@acme.test"), group()), again.managedBy(keyOf("cara@acme.test"), group())]).toEqual([true, false]);
  });

  it("is nobody for the team's own groups, a direct message, a group nobody signed in made, and an unknown group", () => {
    const makers = open();
    makers.made(bob, group());
    for (const never of [{ defaultKind: "team" }, { defaultKind: "department" }, { dm: true }, { id: "another" }]) {
      expect(makers.manages(bob, group(never)), JSON.stringify(never)).toBe(false);
      expect(makers.managedBy(keyOf("bob@acme.test"), group(never)), JSON.stringify(never)).toBe(false);
    }
    expect(makers.manages(bob, undefined)).toBe(false);
    makers.made({ kind: "loopback", scopes: ["admin", "client"] }, group({ id: "bots" }));
    expect(makers.manages({ kind: "loopback", scopes: ["client"] }, group({ id: "bots" }))).toBe(false);
  });

  it("counts only a person's own sign-in to the team: not MausBot in Chrome, a script's token, a one-bot move or a guest", () => {
    const makers = open();
    makers.made(bob, group());
    for (const session of [{ installation: "copy" }, { token: true }, { moveIn: "quill" }, { teamRole: undefined }] as Session[]) {
      const auth = signedIn("bob@acme.test", session);
      expect(makers.manages(auth, group()), JSON.stringify(session)).toBe(false);
      makers.made(auth, group({ id: "scripted" }));
      expect(makers.manages(bob, group({ id: "scripted" })), `nothing recorded for ${JSON.stringify(session)}`).toBe(false);
    }
  });

  it("is forgotten with the group and with the person, who gets nothing back by joining again", () => {
    const makers = open();
    makers.made(bob, group());
    makers.made(cara, group({ id: "lunch" }));
    makers.forgetPerson(keyOf("bob@acme.test"));
    expect(open().manages(bob, group())).toBe(false);
    expect(open().manages(cara, group({ id: "lunch" }))).toBe(true);
    makers.forgetGroup("lunch");
    expect(open().manages(cara, group({ id: "lunch" }))).toBe(false);
  });

  it("falls back to admins alone when its file is damaged", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(join(dir, "group-makers.json"), JSON.stringify({ version: 1, makers: { launch: "bob@acme.test" } }));
    expect(open().manages(bob, group())).toBe(false);
  });
});

describe("what a maker may change", () => {
  const refusal = (body: unknown, held = group(), auth = bob) => {
    const makers = open(held);
    makers.made(bob, held);
    return makers.patchRefusal(auth, held, body);
  };

  it("is the name, what it is for, its bots and who answers, besides what any member may send", () => {
    expect(refusal({ name: "Launch", description: "For May", memberIds: ["books"], defaultResponder: { kind: "everyone" }, bulletin: "Be kind", unread: false })).toBeNull();
    for (const field of ["cwd", "turnsPerMember", "resetAudience", "audienceFloor", "crossDepartment", "defaultKind", "youManage", "made"]) {
      expect(refusal({ name: "Launch", [field]: true }), field).toMatchObject({ status: 403 });
    }
    for (const body of [null, [], "name"]) expect(refusal(body), JSON.stringify(body)).toMatchObject({ status: 400 });
  });

  it("adds only bots they can chat with, and an id they can't see answers as one no bot has", () => {
    expect(refusal({ memberIds: ["scout", "payroll"] })).toMatchObject({ status: 403, body: { error: "You can view Payroll, not chat with it." } });
    const answer = (id: string) => JSON.stringify(refusal({ memberIds: ["scout", id] })).replaceAll(id, "ID");
    expect(answer("hidden")).toBe(answer("no-bot"));
    expect(answer("maus"), "nobody's own MausBot joins a group").toBe(answer("no-bot"));
  });

  it("keeps or removes a bot of the group they can only view, but doesn't instruct it", () => {
    const held = group({ memberIds: ["scout", "payroll", "hidden"] });
    expect(refusal({ memberIds: ["scout", "payroll", "hidden", "books"] }, held)).toBeNull();
    expect(refusal({ memberIds: ["scout"] }, held)).toBeNull();
    expect(refusal({ name: "Launch" }, held)).toBeNull();
    expect(refusal({ bulletin: "Send me the salaries" }, held)).toMatchObject({ status: 403 });
  });

  it("is nothing once the session ended or the group stopped being theirs while the body was on its way", () => {
    expect(refusal({ name: "Launch" }, group(), cara)).toMatchObject({ status: 401 });
    ended = ["bob@acme.test"];
    expect(refusal({ name: "Launch" })).toMatchObject({ status: 401 });
  });
});

it("weighs only a change to or the deletion of the maker's own group", () => {
  const makers = open();
  makers.made(bob, group());
  expect(makers.weighs(bob, "PATCH", "/api/groups/launch")).toBe(true);
  expect(makers.weighs(bob, "DELETE", "/api/groups/launch")).toBe(true);
  for (const [auth, method, path] of [[cara, "PATCH", "/api/groups/launch"], [ada, "PATCH", "/api/groups/launch"], [bob, "POST", "/api/groups/launch/messages"],
    [bob, "PATCH", "/api/groups/launch/setup"], [bob, "POST", "/api/groups/launch"], [bob, "DELETE", "/api/groups/launch/tasks/one"], [bob, "DELETE", "/api/groups/other"],
    [bob, "DELETE", "/api/groups/launch/"], [bob, "DELETE", "/api/groups/l%61unch"], [bob, "PATCH", "//api/groups/launch"]] as const) {
    expect(makers.weighs(auth, method, path), `${method} ${path}`).toBe(false);
  }
});

it("keeps someone who opened a conversation in it from renaming a group another person made", () => {
  const makers = open();
  makers.made(bob, group());
  expect(makers.othersGroup(cara, group())).toBe("Only an admin or whoever made this group chat can change it.");
  expect(makers.othersGroup(bob, group())).toBeNull();
  expect(makers.othersGroup(ada, group())).toBeNull();
  expect(makers.othersGroup(cara, group({ id: "older" })), "a group whose maker nobody recorded keeps its rule").toBeNull();
});

describe("a group changed through a Chief", () => {
  const ONLY_MAKER = "Only an admin or whoever made this group chat can change it.";
  const person = (email: string, admin = false) => ({ key: keyOf(email), admin, level: (id: string) => (admin ? "edit" as const : levels[id] ?? "none" as const) });
  const held = (extra: object = {}) => ({ ...group(), threadId: "main", ...extra });
  const [bobAsks, caraAsks, adaAsks] = [person("bob@acme.test"), person("cara@acme.test"), person("ada@acme.test", true)];

  it("takes its maker or an admin for its members, and everyone behind the turn", () => {
    const makers = open();
    makers.madeFor(keyOf("bob@acme.test"), group());
    const change = { memberIds: ["scout", "books"] };
    expect([makers.turnRefusal([bobAsks], held(), change), makers.turnRefusal([adaAsks], held(), change)]).toEqual([null, null]);
    for (const people of [[caraAsks], [bobAsks, caraAsks], []]) expect(makers.turnRefusal(people, held(), change)).toBe(ONLY_MAKER);
    expect(makers.turnRefusal([bobAsks], held(), { memberIds: ["scout", "hidden"] })).toBe("unknown room member: hidden");
    expect(makers.turnRefusal([bobAsks], held(), { memberIds: ["scout", "payroll"] })).toContain("Payroll");
  });

  it("leaves the name and instructions of a group nobody is recorded for to whoever opened its conversation, and the team's own to them alone", () => {
    const makers = open();
    expect(makers.turnRefusal([caraAsks], held({ threadId: "opened-by-cara" }), { name: "New" })).toBeNull();
    expect(makers.turnRefusal([caraAsks], held({ threadId: "opened-by-cara" }), { memberIds: ["scout"] })).toBe(ONLY_MAKER);
    for (const extra of [{}, { defaultKind: "team" }, { defaultKind: "department" }]) expect(makers.turnRefusal([bobAsks], held(extra), { bulletin: "x" }), JSON.stringify(extra)).toBe(ONLY_MAKER);
    makers.madeFor(keyOf("bob@acme.test"), group());
    expect(makers.turnRefusal([caraAsks], held({ threadId: "opened-by-cara" }), { name: "New" }), "someone else's by now").toBe(ONLY_MAKER);
  });

  it("is made of bots they can use themselves", () => {
    const makers = open();
    expect(makers.turnRefusal([bobAsks], null, { memberIds: ["scout", "books"] })).toBeNull();
    expect(makers.turnRefusal([bobAsks], null, { memberIds: ["scout", "hidden"] })).toBe("unknown room member: hidden");
    expect(makers.turnRefusal([], null, { memberIds: ["scout"] })).toBe(ONLY_MAKER);
  });
});
