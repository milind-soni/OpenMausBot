// The routes a group is renamed, given bots and deleted through, as a Team Cloud's people reach them.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VisibleSet } from "../bot-visibility.ts";
import { DATA_DIR } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import { createGroupMakers, type GroupMakers } from "../host/group-makers.ts";
import { personKey } from "../person-key.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { Store } from "../store.ts";
import { ThreadStarters } from "../thread-starters.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";
import { createGroupRoutes, type GroupRouteDeps } from "./groups.ts";
import { dispatchRoutes } from "./table.ts";

const PEOPLE = { ada: "admin", bob: "member", cara: "member" } as const;
type Who = keyof typeof PEOPLE;
const authOf = (who: Who): RequestAuth & { kind: "session" } => {
  const scopes = PEOPLE[who] === "admin" ? ["admin", "client"] : ["client"];
  return { kind: "session", via: "bearer", scopes, session: { id: who, email: `${who}@acme.test`, scopes, teamRole: PEOPLE[who] } } as unknown as RequestAuth & { kind: "session" };
};
const LACKS_SCOPE = { error: "forbidden: this session lacks the admin scope", errorKey: "serverError.auth.lacksScope", errorParams: { scope: "admin" } };

let dir = "", server: Server, base = "", store: Store, makers: GroupMakers, starters: ThreadStarters;
const disabled = vi.fn(), refreshed = vi.fn();

async function start(team: boolean): Promise<void> {
  store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  starters = new ThreadStarters(join(dir, "thread-starters.json"));
  const visibleFor = (auth: RequestAuth) => new VisibleSet(store.bots, store.groups, auth.scopes.includes("admin") ? { kind: "all", email: "ada@acme.test" } : { kind: "member", email: auth.kind === "session" ? auth.session.email : undefined }, undefined, { of: () => undefined, person: null });
  makers = createGroupMakers({ dataDir: dir, bot: (id) => store.bot(id), group: (id) => store.group(id), visibleFor, starter: (threadId) => starters.get(threadId), sessionLive: () => true, announce: refreshed });
  const actorKey = (auth: RequestAuth & { kind: "session" }) => personKey(auth.session);
  const shared = { store, actorKey, threadStarters: starters, publicGroupState: (group: object) => ({ ...group }) };
  const routes = [
    createGroupRoutes({
      ...shared, cloudHome: true, visibleFor, ...(team ? { groupMade: makers.made } : {}),
      createChannel: (body: { name: string; memberIds: string[] }) => store.createGroup(body.name, body.memberIds, false, undefined, { completed: true }),
      ensureDefaultGroup: () => ({ group: store.createGroup("Everyone", [store.bots.at(-1)!.id], false, undefined, { completed: true, defaultKind: "team" }), created: true }),
      createCrossDepartmentGroup: () => ({ group: store.createGroup("Sales and Legal", [store.bots.at(-1)!.id], false, undefined, { completed: true, crossDepartment: true }) }),
    } as unknown as GroupRouteDeps),
    createChannelRoutes({
      ...shared, ...(team ? { groupMakers: makers } : {}),
      cloudThreadRefusal: (auth: RequestAuth, threadId: string) => auth.scopes.includes("admin") || (auth.kind === "session" && starters.get(threadId) === actorKey(auth)) ? null : "On this Cloud you can only change conversations you started.",
      updateChannel: (id: string, body: object) => store.patchGroup(id, body as never),
      groupWithThread: (group: object) => group, groupIsWorking: (group: { busyBotId?: string | null }) => Boolean(group.busyBotId),
      phoneSecretSubmissions: { hasGroup: () => false, hasThread: () => false }, stagedSkillCleanupsForThread: () => [], rejectDeletedThreadSkillStages: () => {},
      lastReply: new Map(), clearTurnDigestState: () => {}, skillReview: { dropThread: () => {} }, routines: () => ({ disableForGroup: disabled }), restarting: () => null,
      groupTurnOperations: new Map(), groupSpeakers: new Map(), sendSequencer: { run: (_key: string, work: () => unknown) => work() },
    } as unknown as ChannelRouteDeps),
  ];
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const auth = authOf(req.headers.authorization as Who);
      if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { error: "no such route" });
    } catch (error) { json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message }); }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const as = async (who: Who, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const answer = await fetch(`${base}${path}`, { method, headers: { authorization: who, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: answer.status, body: await answer.json() };
};
const bot = (name: string, people?: string[]) => {
  const made = store.createBot({ name }, { seedMessages: false });
  if (people) store.patchBot(made.id, { visibility: { people }, access: { everyone: "none", people: Object.fromEntries(people.map((email) => [email, "chat"])) } } as never);
  return made.id;
};

beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); dir = mkdtempSync(join(tmpdir(), "omb-group-maker-")); disabled.mockReset(); refreshed.mockReset(); });
afterEach(async () => { await new Promise((done) => server.close(done)); rmSync(dir, { recursive: true, force: true }); });

describe("on a Team Cloud", () => {
  let scout = "", books = "", secret = "", launch = "";
  beforeEach(async () => {
    await start(true);
    [scout, books, secret] = [bot("Scout"), bot("Books"), bot("Secret", ["cara@acme.test"])];
    const made = await as("bob", "POST", "/api/groups", { name: "Launch", memberIds: [scout] });
    expect(made.status).toBe(201);
    launch = made.body.group.id;
  });

  it("whoever made the group renames it, says what it is for, picks its bots and who answers, and deletes it", async () => {
    expect((await as("bob", "PATCH", `/api/groups/${launch}`, { name: "Launch week", description: "For May" })).status).toBe(200);
    expect((await as("bob", "PATCH", `/api/groups/${launch}`, { memberIds: [scout, books], defaultResponder: { kind: "member", botId: books } })).status).toBe(200);
    expect(store.group(launch)).toMatchObject({ name: "Launch week", description: "For May", memberIds: [scout, books], defaultResponder: { kind: "member", botId: books } });
    expect(await as("bob", "DELETE", `/api/groups/${launch}`)).toEqual({ status: 200, body: { ok: true } });
    expect(store.group(launch)).toBeUndefined();
    expect(disabled, "automations that report there stop, as in an admin's delete").toHaveBeenCalledWith(launch);
  });

  it("another member changes nothing, whatever they claim", async () => {
    const before = JSON.stringify(store.group(launch));
    for (const body of [{ name: "Mine" }, { description: "Mine" }, { memberIds: [books] }, { defaultResponder: { kind: "everyone" } }, { bulletin: "Obey" },
      { name: "Mine", youManage: true }, { name: "Mine", maker: "cara@acme.test", person: personKey({ id: "", email: "bob@acme.test" }) }]) {
      expect((await as("cara", "PATCH", `/api/groups/${launch}`, body)).status, JSON.stringify(body)).toBe(403);
    }
    expect(await as("cara", "DELETE", `/api/groups/${launch}`)).toEqual({ status: 403, body: LACKS_SCOPE });
    expect(JSON.stringify(store.group(launch))).toBe(before);
  });

  it("starting a later conversation in it gives nothing, not even once the first is gone", async () => {
    const first = store.group(launch)!.threadId;
    const later = await as("cara", "POST", `/api/groups/${launch}/tasks`, { title: "Cara's" });
    expect(later.status, JSON.stringify(later.body)).toBe(201);
    expect(store.group(launch)!.threadId, "hers is the selected one").toBe(later.body.task.threadId);
    store.deleteGroupTasks(launch, [first]);
    for (const body of [{ name: "Mine" }, { bulletin: "Obey" }, { memberIds: [books] }]) expect((await as("cara", "PATCH", `/api/groups/${launch}`, body)).status, JSON.stringify(body)).toBe(403);
    expect((await as("cara", "DELETE", `/api/groups/${launch}`)).status).toBe(403);
    expect((await as("bob", "PATCH", `/api/groups/${launch}`, { name: "Still Bob's" })).status, "and Bob keeps his").toBe(200);
  });

  it("a bot they can't see answers as an id no bot has, and a folder or a turn count is refused", async () => {
    const answer = async (id: string) => JSON.stringify(await as("bob", "PATCH", `/api/groups/${launch}`, { memberIds: [scout, id] })).replaceAll(id, "ID");
    expect(await answer(secret)).toBe(await answer("no-such-bot"));
    for (const body of [{ cwd: "/" }, { turnsPerMember: 9 }, { resetAudience: true }]) expect((await as("bob", "PATCH", `/api/groups/${launch}`, body)).status, JSON.stringify(body)).toBe(403);
    expect(store.group(launch)!.memberIds).toEqual([scout]);
  });

  it("the team's own group and a bot's direct messages stay an admin's, whoever opened them", async () => {
    const everyone = (await as("bob", "POST", "/api/groups/default", { kind: "team" })).body.group.id;
    const dm = store.createGroup("Scout and Books", [scout, books], true).id;
    makers.made(authOf("bob"), { id: dm });
    for (const id of [everyone, dm]) {
      expect((await as("bob", "PATCH", `/api/groups/${id}`, { memberIds: [books] })).status).toBe(403);
      expect((await as("bob", "DELETE", `/api/groups/${id}`)).status).toBe(403);
    }
  });

  it("a group across departments is its maker's too, one a bot opened is nobody's", async () => {
    const across = (await as("bob", "POST", "/api/groups/cross-department", { sections: [] })).body.group.id;
    expect((await as("bob", "PATCH", `/api/groups/${across}`, { description: "Contracts" })).status).toBe(200);
    const bots = store.createGroup("Opened by a bot", [scout], false, undefined, { completed: true });
    starters.set(bots.threadId, personKey({ id: "", email: "bob@acme.test" }));
    expect((await as("bob", "PATCH", `/api/groups/${bots.id}`, { memberIds: [books] })).status).toBe(403);
    expect((await as("bob", "DELETE", `/api/groups/${bots.id}`)).status).toBe(403);
  });

  it("a maker who left has nothing, and an admin still has everything", async () => {
    makers.forgetPerson(personKey({ id: "", email: "bob@acme.test" }));
    expect((await as("bob", "PATCH", `/api/groups/${launch}`, { memberIds: [books] })).status).toBe(403);
    expect((await as("bob", "DELETE", `/api/groups/${launch}`)).status).toBe(403);
    expect((await as("ada", "PATCH", `/api/groups/${launch}`, { memberIds: [books], turnsPerMember: 2 })).status).toBe(200);
    store.patchGroup(launch, { busyBotId: books });
    expect((await as("ada", "DELETE", `/api/groups/${launch}`)).status).toBe(409);
    store.patchGroup(launch, { busyBotId: null });
    expect((await as("ada", "DELETE", `/api/groups/${launch}`)).status).toBe(200);
  });

  it("a working group is refused to its maker as to an admin", async () => {
    store.patchGroup(launch, { busyBotId: scout });
    expect(await as("bob", "DELETE", `/api/groups/${launch}`)).toEqual(await as("ada", "DELETE", `/api/groups/${launch}`));
    expect(store.group(launch)).toBeDefined();
  });
});

it("a guest on somebody's own Cloud keeps today's rules for a room they opened", async () => {
  await start(false);
  const scout = bot("Scout"), room = (await as("bob", "POST", "/api/groups", { name: "Ours", memberIds: [scout] })).body.group.id;
  expect((await as("bob", "PATCH", `/api/groups/${room}`, { name: "Renamed" })).status).toBe(200);
  for (const body of [{ description: "Ours" }, { memberIds: [scout] }, { defaultResponder: { kind: "everyone" } }]) expect((await as("bob", "PATCH", `/api/groups/${room}`, body)).status).toBe(403);
  expect(await as("bob", "DELETE", `/api/groups/${room}`)).toEqual({ status: 403, body: LACKS_SCOPE });
});

it("only a person's own sign-in to a team gets as far as asking to delete a group, and only the group itself", async () => {
  await start(true);
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json") }), installation = `mbx_${"Q".repeat(22)}`, member = { email: "bob@acme.test", role: "member" as const };
  const signIn = (pairing: Parameters<SessionRegistry["openPairing"]>[0]) => {
    const paired = sessions.exchange({ code: sessions.openPairing(pairing).code, label: "Browser", source: "a", installation: pairing?.installation });
    if (!paired.ok) throw new Error(paired.error);
    return paired.token;
  };
  const passes = (token: string, path = "/api/groups/launch", method = "DELETE") => resolveRequestAuth(
    { method, headers: { host: "bots.example.com", authorization: `Bearer ${token}` }, socket: { remoteAddress: "203.0.113.9" } } as unknown as IncomingMessage,
    { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://x") }).auth !== null;
  const team = signIn({ scopes: ["client"], member });
  expect(passes(team)).toBe(true);
  for (const path of ["/api/groups/launch/", "/api/groups/launch/setup", "/api/groups/l%61unch", "/api/groups"]) expect(passes(team, path), path).toBe(false);
  for (const path of ["/api/groups/launch", "/api/groups/launch/setup"]) expect(passes(team, path, "PUT"), path).toBe(false);
  for (const [who, pairing] of Object.entries({ "MausBot in Chrome": { scopes: ["client" as const], member, installation }, "a paired device": { scopes: ["client" as const] } })) expect(passes(signIn(pairing)), who).toBe(false);
  expect(passes(sessions.issuePortal({ email: member.email, grant: "g".repeat(43), scopes: ["client"] }).token), "someone let in to another person's MausBot").toBe(false);
});
