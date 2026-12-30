import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { memberBot, sameAudience, VisibleSet, type DepartmentRule, type VisibilityBot, type VisibilityGroup, type Viewer } from "./bot-visibility.ts";
import { DATA_DIR } from "./config.ts";
import { audienceOf, configureDepartmentAccess, departmentHasExtraPeople, departmentLevel, departmentShares, inDepartment, leadsDepartment, mayManageDepartment, mayOpenDepartmentGroup } from "./department-access.ts";
import { peerAllowed } from "./peer-roster.ts";
import { relayedSendRefusal } from "./host/bot-access-gate.ts";
import { callRoute } from "./routes/call-route.ts";
import { createGroupRoutes } from "./routes/groups.ts";
import { createSidebarSectionRoutes, type SidebarSectionRouteDeps } from "./routes/sidebar-sections.ts";
import { createTeamContextRoutes } from "./routes/team-context.ts";
import { departmentPeopleNow, ensureSections, readDepartmentMembers, readSectionContext, writeDepartmentMembers } from "./section-context.ts";

const MAYA = "maya@example.com", LEO = "leo@example.com", OUTSIDER = "sam@elsewhere.example";
const ORGANIZATION = new Set([MAYA, LEO, "admin@example.com"]);
const RULE: DepartmentRule = { audience: audienceOf, level: departmentLevel, member: inDepartment, shares: departmentShares, extraPeople: departmentHasExtraPeople };
/** A Team Cloud: every conversation here is the team's. */
const TEAM = { of: () => "team" as const, person: null };

const bot = (id: string, extra: Partial<VisibilityBot> & { hidden?: boolean; defaultBot?: unknown } = {}): VisibilityBot =>
  ({ id, threadId: `t-${id}`, section: "Sales", visibility: "admins", access: { everyone: "none", people: {} }, ...extra });
const member = (email: string): Viewer => ({ kind: "member", email });
const seen = (bots: VisibilityBot[], email: string, groups: VisibilityGroup[] = []) => new VisibleSet(bots, groups, member(email), undefined, TEAM, RULE);
const session = (email: string, scopes: RequestAuth["scopes"] = ["client"]): RequestAuth =>
  ({ kind: "session", scopes, session: { id: "s", email, membershipAuthority: "team" } } as unknown as RequestAuth);

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  configureDepartmentAccess({ member: (email) => ORGANIZATION.has(email), people: departmentPeopleNow });
  ensureSections(["Sales", "Support"]);
});
afterEach(() => configureDepartmentAccess(null));

describe("a department's people list gives access to its bots", () => {
  it("shows a restricted department bot, and one added later, to a listed organization member who can chat with both", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }]);
    const first = bot("closer");
    expect(seen([first], MAYA).bot("closer")).toBe(true);
    expect(seen([first], MAYA).level("closer")).toBe("chat");
    expect(seen([first], MAYA).thread("t-closer")).toBe(true);
    // No grant was written, so a bot that joins the department afterwards is covered the same way.
    const later = bot("prospector");
    const both = seen([first, later], MAYA);
    expect(both.bot("prospector")).toBe(true);
    expect(both.level("prospector")).toBe("chat");
    expect(first.access).toEqual({ everyone: "none", people: {} });
    expect(both.sections(["Sales", "Support"])).toEqual(["Sales"]);
    expect(relayedSendRefusal({ ...first, name: "Closer" }, MAYA, false)).toBeNull();
  });

  it("gives nothing in another department, to someone not listed, or to a listed address outside the organization", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }, { name: "Sam", email: OUTSIDER }]);
    const bots = [bot("closer"), bot("helper", { section: "Support" })];
    expect(seen(bots, MAYA).bot("helper")).toBe(false);
    expect(seen(bots, LEO).bot("closer")).toBe(false);
    expect(seen(bots, OUTSIDER).bot("closer")).toBe(false);
    expect(seen(bots, OUTSIDER).level("closer")).toBe("none");
    expect(relayedSendRefusal({ ...bots[0]!, name: "Closer" }, LEO, false)).not.toBeNull();
  });

  it("takes the access away at once when the person leaves the list", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }, { name: "Leo", email: LEO }]);
    const bots = [bot("closer")];
    expect(seen(bots, MAYA).bot("closer")).toBe(true);
    writeDepartmentMembers("Sales", [{ name: "Leo", email: LEO }]);
    expect(seen(bots, MAYA).bot("closer")).toBe(false);
    expect(seen(bots, MAYA).level("closer")).toBe("none");
    expect(seen(bots, LEO).bot("closer")).toBe(true);
  });

  it("lets a Lead edit the department's bots", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA, lead: true }, { name: "Leo", email: LEO }]);
    const bots = [bot("closer")];
    expect(seen(bots, MAYA).level("closer")).toBe("edit");
    expect(seen(bots, LEO).level("closer")).toBe("chat");
    expect(leadsDepartment(MAYA, "Sales")).toBe(true);
    expect(leadsDepartment(MAYA, "Support")).toBe(false);
    expect(leadsDepartment(LEO, "Sales")).toBe(false);
  });

  it("never covers a person's own default bot or a hidden bot", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA, lead: true }]);
    const own = bot("leos-own", { defaultBot: { person: LEO }, visibility: { people: [LEO] } });
    const hidden = bot("worker", { hidden: true });
    const set = seen([own, hidden], MAYA);
    expect(set.bot("leos-own")).toBe(false);
    expect(set.bot("worker")).toBe(false);
    expect(departmentLevel(own, MAYA)).toBe("none");
    expect(audienceOf(own)).toEqual({ people: [LEO] });
  });

  it("keeps a bot's own sharing: the higher of its grant and the department's, and an open bot stays open", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }]);
    const granted = bot("closer", { visibility: { people: [MAYA, LEO] }, access: { everyone: "none", people: { [MAYA]: "edit", [LEO]: "view" } } });
    const open = bot("greeter", { visibility: "everyone", access: { everyone: "view", people: {} } });
    expect(seen([granted, open], MAYA).level("closer")).toBe("edit");
    expect(seen([granted, open], LEO).level("closer")).toBe("view");
    expect(seen([granted, open], LEO).bot("greeter")).toBe(true);
    expect(seen([granted, open], LEO).level("greeter")).toBe("view");
    expect(seen([granted, open], MAYA).level("greeter")).toBe("chat");
    expect(audienceOf(open)).toBe("everyone");
  });

  it("leaves an admin's view, and a place that is not a Team Cloud, as they were", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }]);
    const bots = [bot("closer")];
    const admin = new VisibleSet(bots, [], { kind: "all", email: "admin@example.com" }, undefined, TEAM, RULE);
    expect(admin.level("closer")).toBe("edit");
    configureDepartmentAccess(null);
    expect(seen(bots, MAYA).bot("closer")).toBe(false);
    expect(audienceOf(bots[0]!)).toBe("admins");
  });

  it("shows the department's own group to its people, whatever floor the room was made with", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }]);
    const bots = [bot("closer"), bot("prospector"), bot("helper", { section: "Support" })];
    const groups: VisibilityGroup[] = [
      { id: "sales", threadId: "t-sales", memberIds: ["closer", "prospector"], section: "Sales", defaultKind: "department", audienceFloor: "admins" },
      { id: "other", threadId: "t-other", memberIds: ["closer", "prospector"], section: "Sales", audienceFloor: "admins" },
      { id: "support", threadId: "t-support", memberIds: ["helper"], section: "Support", defaultKind: "department", audienceFloor: "admins" },
    ];
    expect(seen(bots, MAYA, groups).group("sales")).toBe(true);
    expect(seen(bots, MAYA, groups).thread("t-sales")).toBe(true);
    expect(seen(bots, MAYA, groups).group("other")).toBe(false);
    expect(seen(bots, MAYA, groups).group("support")).toBe(false);
    expect(seen(bots, LEO, groups).group("sales")).toBe(false);
  });

  it("says on a bot's copy that its department shares it, so it is listed with the team's", () => {
    const closer = bot("closer", { createdBy: MAYA } as Partial<VisibilityBot>);
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }]);
    expect(departmentShares(closer), "nobody but whoever looks after it").toBe(false);
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }, { name: "Leo", email: LEO }]);
    expect(departmentShares(closer)).toBe(true);
    const admin = new VisibleSet([closer], [], { kind: "all", email: "admin@example.com" }, undefined, TEAM, RULE);
    expect(memberBot({ id: "closer", threadId: "t-closer", visibility: "admins" }, admin)).toMatchObject({ yourAccess: "edit", departmentShared: true, onlyPeopleAdded: true });
    expect(memberBot({ id: "closer", threadId: "t-closer", visibility: "admins" }, seen([closer], LEO))).toMatchObject({ yourAccess: "chat", departmentShared: true });
    expect(departmentShares(bot("helper", { section: "Support" }))).toBe(false);
    const withOutside = bot("closer", { createdBy: MAYA, visibility: { people: [MAYA, "guest@example.com"] } } as Partial<VisibilityBot>);
    const adminExtra = new VisibleSet([withOutside], [], { kind: "all", email: "admin@example.com" }, undefined, TEAM, RULE);
    expect(memberBot({ id: "closer", threadId: "t-closer", visibility: { people: [MAYA, "guest@example.com"] } }, adminExtra)).toMatchObject({ departmentShared: true, departmentPlusPeople: true, onlyPeopleAdded: true });
  });

  it("keeps the wall between bots at who really sees them", () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA }]);
    const closer = bot("closer"), prospector = bot("prospector"), helper = bot("helper", { section: "Support" });
    // Two restricted bots of one department still reach each other; one elsewhere no longer shares their audience,
    // so Sales people never read Support's words through a Sales bot.
    expect(peerAllowed(closer, prospector)).toBe(true);
    expect(sameAudience(closer.visibility, helper.visibility)).toBe(true);
    expect(peerAllowed(closer, helper)).toBe(false);
  });

  it("activates pre-assigned department access as soon as an invited email joins the Organization", () => {
    const invited = "newcomer@example.com";
    const org = new Set(ORGANIZATION);
    configureDepartmentAccess({ member: (email) => org.has(email), people: departmentPeopleNow });
    writeDepartmentMembers("Sales", [{ name: "Newcomer", email: invited, lead: true }]);
    const closer = bot("closer");
    expect(seen([closer], invited).bot("closer")).toBe(false);
    expect(seen([closer], invited).level("closer")).toBe("none");
    // Once the person signs in and appears in the Organization member roster, their department access is live immediately.
    org.add(invited);
    configureDepartmentAccess({ member: (email) => org.has(email), people: departmentPeopleNow });
    expect(seen([closer], invited).bot("closer")).toBe(true);
    expect(seen([closer], invited).level("closer")).toBe("edit");
    expect(leadsDepartment(invited, "Sales")).toBe(true);
  });
});

describe("who may change a department's people and brief", () => {
  const broadcasts: string[] = [];
  /** How many people the list had when it was read, and when who sees its bots was told. */
  const told: Array<[number, number]> = [];
  const editable = new Set<string>(), moves: Array<[string, string[], string[]]> = [];
  const deps = (): SidebarSectionRouteDeps => ({
    store: { sections: ["Sales", "Support"], bot: () => undefined, updateTeamMembers: (section: string, add: string[], remove: string[]) => { moves.push([section, add, remove]); return { ok: true, bots: [] }; } } as unknown as SidebarSectionRouteDeps["store"],
    teamComputers: {} as SidebarSectionRouteDeps["teamComputers"],
    maxBots: 100,
    assertTeamComputerChangeIdle: () => {},
    wireBot: (record) => record as never,
    visibleFor: () => ({ everything: false, member: true, sections: () => ["Sales"] }),
    mayManage: mayManageDepartment,
    mayEditBot: (auth, botId) => auth.kind === "loopback" || auth.scopes.includes("admin") || editable.has(botId),
    peopleChange: (section) => { const before = readDepartmentMembers(section).length; return () => { broadcasts.push(section); told.push([before, readDepartmentMembers(section).length]); }; },
  });
  const put = (auth: RequestAuth, section: string, people: unknown[]) =>
    callRoute(createSidebarSectionRoutes(deps()), { method: "PUT", path: `/api/sidebar-sections/members?section=${section}`, auth, body: { people } });
  const patch = (auth: RequestAuth, section: string, change: unknown) =>
    callRoute(createSidebarSectionRoutes(deps()), { method: "PATCH", path: `/api/sidebar-sections/members?section=${section}`, auth, body: change });

  beforeEach(() => {
    broadcasts.length = told.length = 0;
    moves.length = 0;
    editable.clear();
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA, lead: true }, { name: "Leo", email: LEO }]);
    writeDepartmentMembers("Support", [{ name: "Leo", email: LEO }]);
  });

  it("lets a client session reach the two routes, whose handlers decide", () => {
    for (const method of ["PUT", "PATCH"]) expect(requiredScope(method, "/api/sidebar-sections/members")).toBe("client");
    expect(requiredScope("PATCH", "/api/sidebar-sections/bots"), "no other route of a department takes one").toBe("admin");
    expect(requiredScope("PUT", "/api/section-context")).toBe("client");
    expect(requiredScope("GET", "/api/section-context")).toBe("client");
    for (const [method, path] of [["PATCH", "/api/sidebar-sections"], ["DELETE", "/api/sidebar-sections"], ["PUT", "/api/sidebar-sections/coordination"],
      ["POST", "/api/sidebar-sections"], ["PUT", "/api/sidebar-sections"], ["POST", "/api/team-memory"]] as const) {
      expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
    }
  });

  it("lets a Lead save their own department's people, and tells who sees its bots", async () => {
    const reply = await put(session(MAYA), "Sales", [{ name: "Maya Chen", email: MAYA, lead: true }]);
    expect(reply.status).toBe(200);
    expect(readDepartmentMembers("Sales").map((person) => person.email)).toEqual([MAYA]);
    expect(broadcasts).toEqual(["Sales"]);
    // A Lead's copy of the people carries only the departments they see.
    expect(Object.keys((reply.body.departmentMeta as { members: object }).members)).toEqual(["Sales"]);
  });

  it("makes one change and keeps everyone it does not name, whoever else changed the list meanwhile", async () => {
    const people = () => readDepartmentMembers("Sales").map(({ email, role, lead }) => [email, role, lead]);
    expect((await patch(session(MAYA), "Sales", { add: { id: OUTSIDER, name: "Sam", email: OUTSIDER } })).body).toMatchObject({ section: "Sales", people: [{ email: MAYA }, { email: LEO }, { email: OUTSIDER }] });
    await put(session(MAYA), "Sales", [{ name: "Maya Chen", email: MAYA, lead: true }, { name: "Sam", email: OUTSIDER }]);
    await patch(session(MAYA), "Sales", { change: OUTSIDER, role: "Contractor" });
    await patch(session(MAYA), "Sales", { change: LEO, lead: true });
    expect(people(), "Leo was taken off, and a Lead mark does not bring him back").toEqual([[MAYA, undefined, true], [OUTSIDER, "Contractor", undefined]]);
    const reply = await patch(session(MAYA), "Sales", { remove: OUTSIDER });
    expect(Object.keys((reply.body.departmentMeta as { members: object }).members)).toEqual(["Sales"]);
    expect(people()).toEqual([[MAYA, undefined, true]]);
    expect(broadcasts, "who sees its bots follows each one").toEqual(Array(5).fill("Sales"));
    expect(told, "read before it is saved, and told after").toEqual([[2, 3], [3, 2], [2, 2], [2, 2], [2, 1]]);
  });

  it("takes one well-formed change at a time, and nothing else", async () => {
    const before = readDepartmentMembers("Sales");
    for (const change of [{}, null, { people: [] }, { add: { name: "No id" } }, { add: { id: "x", name: "X", extra: true } }, { change: LEO, email: MAYA }, { change: "" }, { remove: 7 }, { remove: LEO, change: LEO }]) {
      expect((await patch(session(MAYA), "Sales", change)).status, JSON.stringify(change)).toBe(400);
    }
    expect(readDepartmentMembers("Sales")).toEqual(before);
    expect(broadcasts).toEqual([]);
    const full = writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA, lead: true }, ...Array.from({ length: 199 }, (_, n) => ({ name: `Person ${n}` }))]);
    expect((await patch(session(MAYA), "Sales", { add: { id: LEO, name: "Leo", email: LEO } })).status, "one more than a department holds").toBe(400);
    expect(readDepartmentMembers("Sales")).toEqual(full);
  });

  it("refuses a member who is not a Lead, and a Lead of another department, as a missing department is refused", async () => {
    const before = readDepartmentMembers("Sales");
    expect((await patch(session(LEO), "Sales", { remove: MAYA })).status).toBe(404);
    expect((await patch(session(MAYA), "Support", { add: { id: MAYA, name: "Maya Chen", email: MAYA } })).status).toBe(404);
    expect((await put(session(LEO), "Sales", [])).status).toBe(404);
    expect((await put(session(MAYA), "Support", [])).status).toBe(404);
    expect((await put(session(OUTSIDER), "Sales", [])).status).toBe(404);
    expect(readDepartmentMembers("Sales")).toEqual(before);
    expect(readDepartmentMembers("Support")).toHaveLength(1);
    expect(broadcasts).toEqual([]);
  });

  it("still takes the owner and an admin", async () => {
    expect((await put({ kind: "loopback", scopes: ["admin", "client"] }, "Support", [])).status).toBe(200);
    expect((await put(session(LEO, ["admin", "client"]), "Sales", [])).status).toBe(200);
  });

  it("keeps people who are not organization members through a save, with no access for them", async () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA, lead: true }, { name: "Priya (agency)" }, { name: "Sam", email: OUTSIDER, role: "Contractor" }]);
    const loaded = readDepartmentMembers("Sales");
    const reply = await put(session(MAYA), "Sales", [...loaded, { name: "Leo", email: LEO }]);
    expect(reply.status).toBe(200);
    expect(readDepartmentMembers("Sales").map((person) => person.name)).toEqual(["Maya Chen", "Priya (agency)", "Sam", "Leo"]);
    expect(readDepartmentMembers("Sales")[2]).toMatchObject({ email: OUTSIDER, role: "Contractor" });
    expect(inDepartment(OUTSIDER, "Sales")).toBe(false);
    expect(inDepartment(LEO, "Sales")).toBe(true);
  });

  it("lets a Lead move bots they can edit into and out of their own department, and nothing else", async () => {
    const move = (auth: RequestAuth, section: string, addBotIds: string[], removeBotIds: string[] = [], path = "/api/sidebar-sections/bots") =>
      callRoute(createSidebarSectionRoutes(deps()), { method: "PUT", path: `${path}?section=${section}`, auth, body: { addBotIds, removeBotIds } });
    editable.add("closer").add("quoter");
    expect(requiredScope("PUT", "/api/sidebar-sections/bots")).toBe("client");
    const moved = await move(session(MAYA), "Sales", ["quoter"], ["closer"]);
    expect(moved.status).toBe(200);
    expect(moved.body.sections, "only the departments she sees").toEqual(["Sales"]);
    expect(moves).toEqual([["Sales", ["quoter"], ["closer"]]]);
    expect((await move(session(MAYA), "Sales", ["helper"])).status, "a bot she cannot edit").toBe(403);
    expect((await move(session(MAYA), "Sales", [], ["helper"])).status).toBe(403);
    expect((await move(session(MAYA), "Support", ["quoter"])).status, "another department").toBe(404);
    expect((await move(session(LEO), "Sales", ["quoter"])).status, "a member who is no Lead").toBe(404);
    expect(moves).toHaveLength(1);
    expect((await move(session(LEO, ["admin", "client"]), "Support", ["helper"], [], "/api/sidebar-sections")).status, "an admin, as before").toBe(200);
  });

  it("ignores what an older app still sends", async () => {
    const reply = await callRoute(createSidebarSectionRoutes(deps()), { method: "PUT", path: "/api/sidebar-sections/members?section=Sales", auth: session(MAYA),
      body: { people: [{ name: "Maya Chen", email: MAYA, lead: true }], syncBotAccess: true, accessLevel: "edit" } });
    expect(reply.status).toBe(200);
  });

  it("lets a Lead read and write their own department's brief, and nobody else's", async () => {
    const routes = createTeamContextRoutes({ store: { sections: ["Sales", "Support"], bots: [], groups: [] }, teamMemory: {} as never, settleNote: () => {}, mayManage: mayManageDepartment });
    const brief = (auth: RequestAuth, section: string, method = "PUT") =>
      callRoute(routes, { method, path: `/api/section-context?section=${section}`, auth, body: { text: "Close the quarter." } });
    expect((await brief(session(MAYA), "Sales")).status).toBe(200);
    expect(readSectionContext("Sales")?.text).toBe("Close the quarter.");
    expect((await brief(session(MAYA), "Sales", "GET")).body.text).toBe("Close the quarter.");
    expect((await brief(session(MAYA), "Support")).status).toBe(404);
    expect((await brief(session(MAYA), "")).status).toBe(404);
    expect((await brief(session(LEO), "Sales")).status).toBe(404);
    expect((await brief(session(LEO), "Sales", "GET")).status).toBe(404);
    expect(readSectionContext("Support")).toBeNull();
    expect((await brief(session(LEO, ["admin", "client"]), "Support")).status).toBe(200);
  });
});

describe("a department's own group opens for its people", () => {
  const opened: string[] = [];
  const routes = () => createGroupRoutes({
    store: { sections: ["Sales", "Support"] } as never, cloudHome: false,
    // Leo sees a Sales bot shared with him personally, so Sales is among his sections.
    visibleFor: () => ({ everything: false, sections: (all: readonly string[]) => [...all] }) as never,
    actorKey: () => "", threadStarters: { set: () => {} }, createChannel: () => { throw new Error("unused"); }, publicGroupState: (group) => group as never,
    mayOpenDepartment: mayOpenDepartmentGroup,
    ensureDefaultGroup: (target) => { opened.push(target.kind === "department" ? target.section : "team"); return { error: "stop here", status: 418 }; },
  });
  const open = (auth: RequestAuth, section: string) => callRoute(routes(), { method: "POST", path: "/api/groups/default", auth, body: { kind: "department", section } });

  it("is refused like a missing one to someone off its list who sees a bot filed there, before anything is made", async () => {
    writeDepartmentMembers("Sales", [{ name: "Maya Chen", email: MAYA, lead: true }]);
    opened.length = 0;
    expect((await open(session(LEO), "Sales")).status).toBe(404);
    expect(opened).toEqual([]);
    expect((await open(session(MAYA), "Sales")).status).toBe(418);
    expect((await open(session("admin@example.com", ["client", "admin"]), "Sales")).status).toBe(418);
    expect(opened).toEqual(["Sales", "Sales"]);
  });

  it("is the owner's and admins' alone while a department's list names nobody", () => {
    expect(mayOpenDepartmentGroup(session(LEO), "Support")).toBe(false);
    expect(mayOpenDepartmentGroup(session("admin@example.com", ["client", "admin"]), "Support")).toBe(true);
    writeDepartmentMembers("Support", [{ name: "Maya Chen", email: MAYA }]);
    expect(mayOpenDepartmentGroup(session(LEO), "Support")).toBe(false);
    expect(mayOpenDepartmentGroup(session(MAYA), "Support")).toBe(true);
  });
});
