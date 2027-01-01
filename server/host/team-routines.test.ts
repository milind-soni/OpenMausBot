import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { RESULTS_JUST_ME } from "../../shared/routines.ts";
import { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine } from "../routines.ts";
import { closedKey } from "../thread-starters.ts";
import { createTeamRoutines, type TeamRoutinesDeps } from "./team-routines.ts";

const BOB = "bob@acme.test", bob = personKey({ id: "", email: BOB });
const OLIVE = "olive@acme.test", olive = personKey({ id: "", email: OLIVE });
const session = (email: string) => ({ kind: "session", scopes: ["client"], session: { id: `s-${email}`, email } }) as unknown as RequestAuth;

function fixture(team = true) {
  const starters = new Map<string, string>([["bob-chat", bob], ["bob-old-results", bob]]);
  const tasks = [
    { threadId: "main", title: "Scout" },
    { threadId: "bob-old-results", title: "Standup · Results" },
    { threadId: "bob-chat", title: "Bob's plans" },
  ];
  const writers = new Map<string, string>();
  const opened: Array<[string, string, string]> = [];
  const listed: Routine[] = [];
  const file = { unreadable: false };
  const webhooks = new Map<string, { maker: string | null; botId: string; groupId?: string }>();
  const deps: TeamRoutinesDeps = {
    team,
    privateTo: (threadId) => starters.get(threadId) ?? null,
    task: (_botId, threadId) => tasks.find((task) => task.threadId === threadId),
    ownBot: (botId) => (botId === "bobs-mausbot" ? bob : null),
    routines: () => ({ listRoutines: () => listed, schedulerState: () => ({ unreadable: file.unreadable }) }) as never,
    authors: { forget: () => {}, wrote: (id, person) => { writers.set(id, person); }, writer: (id) => writers.get(id), remove: () => {}, persist: () => {} },
    withWriter: (_writer, work) => work(),
    tasks: () => tasks,
    openChat: (botId, title, person) => { opened.push([botId, title, person]); starters.set("new-chat", person); return "new-chat"; },
    threadRefusal: () => "On this Cloud you can only change conversations you started.",
    roomBots: (groupId) => (groupId === "launch" ? ["scout", "ledger"] : undefined),
    webhook: (id) => webhooks.get(id),
  };
  return { host: createTeamRoutines(deps), starters, writers, opened, tasks, listed, webhooks, file };
}
const routine = (fields: Partial<Routine>) => ({ id: "r1", name: "Standup", botId: "scout", ...fields }) as Routine;

describe("createTeamRoutines", () => {
  it("opens a shared routine's chats as the team, whoever wrote it, and a private one's as its person", () => {
    const { host, writers } = fixture();
    writers.set("r1", bob);
    expect(host.opener(routine({}))).toBe(CLOUD_NOBODY_KEY);
    expect(host.opener(routine({ resultsThreadId: "main" }))).toBe(CLOUD_NOBODY_KEY);
    expect(host.opener(routine({ sourceThreadId: "bob-chat" }))).toBe(bob);
    expect(host.opener(routine({ botId: "bobs-mausbot" }))).toBe(bob);
    writers.set("r1", CLOUD_OUTSIDE_KEY);
    expect(host.opener(routine({}))).toBe(CLOUD_OUTSIDE_KEY);
    expect(fixture(false).host.opener(routine({}))).toBeNull();
  });

  it("gives a template the shared places' routines, and nobody's own", () => {
    const { host, listed } = fixture();
    listed.push(routine({ id: "shared", resultsThreadId: "main" }), routine({ id: "asked-in-private", sourceThreadId: "bob-chat" }),
      routine({ id: "reports-in-private", resultsThreadId: "bob-chat" }), routine({ id: "his-mausbot", botId: "bobs-mausbot" }));
    expect(host.forTemplates().map((one) => one.id)).toEqual(["shared"]);
  });

  it("says whose a routine or a webhook is, with every bot of the group chat it is for", () => {
    const { host, listed, writers, webhooks } = fixture();
    listed.push(routine({ id: "daily", resultsThreadId: "main" }), routine({ id: "goal", target: "room-goal", groupId: "launch" }));
    writers.set("daily", bob).set("goal", bob);
    webhooks.set("orders", { maker: bob, botId: "scout" }).set("news", { maker: bob, botId: "scout", groupId: "launch" })
      .set("gone-room", { maker: bob, botId: "scout", groupId: "deleted" }).set("older", { maker: null, botId: "scout" });
    expect(host.work("daily")).toEqual({ author: bob, botIds: ["scout"] });
    expect(host.work("goal")).toEqual({ author: bob, botIds: ["scout", "ledger"] });
    expect(host.work("orders")).toEqual({ author: bob, botIds: ["scout"] });
    expect(new Set(host.work("news")!.botIds)).toEqual(new Set(["scout", "ledger"]));
    expect(host.work("gone-room")).toEqual({ author: bob, botIds: ["scout"] });
    expect(host.work("older")).toEqual({ author: null, botIds: ["scout"] });
    expect(host.work("neither")).toBeUndefined();
  });

  it("moves results that sit outside where the routine lives, a shared one's old private results chat included", () => {
    const { host } = fixture();
    expect(host.reportsElsewhere(routine({ resultsThreadId: "bob-old-results" })), "a shared routine, its writer's old chat").toBe(true);
    expect(host.reportsElsewhere(routine({ resultsThreadId: "main" }))).toBe(false);
    expect(host.reportsElsewhere(routine({ sourceThreadId: "bob-chat", resultsThreadId: "main" })), "a private one into the shared chat").toBe(true);
    expect(host.reportsElsewhere(routine({ resultsThreadId: "bob-chat" }))).toBe(false);
    expect(fixture(false).host.reportsElsewhere(routine({ resultsThreadId: "bob-old-results" }))).toBe(false);
  });

  it("knows a routine whose home is closed to everyone, and gives one that only reported into a closed chat another", () => {
    const { host, starters, listed } = fixture();
    for (const threadId of ["bob-chat", "bob-old-results"]) starters.set(threadId, closedKey(threadId));
    listed.push(routine({ id: "asked-there", sourceThreadId: "bob-chat" }), routine({ id: "reports-there", resultsThreadId: "bob-old-results" }), routine({ id: "shared" }));
    expect(["asked-there", "reports-there", "shared", "gone"].map(host.homeClosed)).toEqual([true, false, false, false]);
    expect(["asked-there", "reports-there", "shared", "gone"].map(host.usesClosed)).toEqual([true, true, false, false]);
    expect(host.reportsElsewhere(listed[1]!)).toBe(true);
  });

  it("lets a member point results at any chat they read, refuses another person's MausBot, and keeps the Cloud's rule off a team", () => {
    const { host } = fixture();
    expect(host.bodyRefusal(session(BOB), { botId: "scout", resultsThreadId: "main" })).toBeNull();
    expect(host.bodyRefusal(session(OLIVE), { botId: "bobs-mausbot", name: "x" })).toEqual({ status: 404, error: "no such bot" });
    expect(host.bodyRefusal(session(BOB), { botId: "bobs-mausbot", name: "x" })).toBeNull();
    expect(fixture(false).host.bodyRefusal(session(BOB), { resultsThreadId: "main" })?.status).toBe(403);
  });

  it("makes Just me the person's own private chat with the bot, or a new one", () => {
    const { host, opened, tasks } = fixture();
    expect(host.justMe(session(BOB), { botId: "scout", name: "Kumquat", resultsThreadId: RESULTS_JUST_ME })).toMatchObject({ resultsThreadId: "bob-chat" });
    expect(host.justMe(session(OLIVE), { botId: "scout", name: "Kumquat", resultsThreadId: RESULTS_JUST_ME })).toMatchObject({ resultsThreadId: "new-chat" });
    expect(opened).toEqual([["scout", "Kumquat", olive]]);
    tasks.splice(2, 1);
    expect(host.justMe(session(BOB), { botId: "scout", name: "Standup", resultsThreadId: RESULTS_JUST_ME }), "never the chat a routine opened for itself").toMatchObject({ resultsThreadId: "new-chat" });
    const plain = { botId: "scout", resultsThreadId: "main" };
    expect(host.justMe(session(BOB), plain)).toBe(plain);
  });

  it("makes a new routine that names no audience its writer's alone, and widens nothing the person did not choose", () => {
    const { host, opened } = fixture();
    expect(host.justMe(session(BOB), { botId: "scout", name: "Kumquat" }), "nothing said: his own chat").toMatchObject({ resultsThreadId: "bob-chat" });
    expect(host.justMe(session(OLIVE), { botId: "scout", name: "Kumquat", target: "bot" })).toMatchObject({ resultsThreadId: "new-chat" });
    expect(opened).toEqual([["scout", "Kumquat", olive]]);
    // The person's own choice still stands: the shared chat by id, and an older app's null.
    const shared = { botId: "scout", name: "Standup", resultsThreadId: "main" }, older = { botId: "scout", name: "Standup", resultsThreadId: null };
    expect(host.justMe(session(BOB), shared)).toBe(shared);
    expect(host.justMe(session(BOB), older)).toBe(older);
    // A change to an existing routine that names no audience moves nothing.
    const change = { name: "Renamed" };
    expect(host.justMe(session(BOB), change, "r1")).toBe(change);
    // Their own MausBot's are theirs already; a group chat's goal has the group chat's audience.
    const own = { botId: "bobs-mausbot", name: "Morning note" }, goal = { botId: "scout", groupId: "room", target: "room-goal", name: "Goal" };
    expect(host.justMe(session(BOB), own)).toBe(own);
    expect(host.justMe(session(BOB), goal)).toBe(goal);
    // No session (the server's own work) and anywhere off a team: as it was.
    const unsaid = { botId: "scout", name: "Kumquat" };
    expect(host.justMe({ kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth, unsaid)).toBe(unsaid);
    expect(fixture(false).host.justMe(session(BOB), unsaid)).toBe(unsaid);
  });

  it("tells a leave that the routines can't be read, never that there are none", () => {
    const { host, listed, file } = fixture();
    listed.push(routine({ id: "r1" }));
    expect(host.leaving.routines().map((one) => one.id)).toEqual(["r1"]);
    file.unreadable = true;
    expect(() => host.leaving.routines()).toThrow(/could not be read/);
  });

  it("never falls back to the shared place when no private chat can be opened", () => {
    const starters = new Map<string, string>();
    const host = createTeamRoutines({ team: true, privateTo: (threadId) => starters.get(threadId) ?? null, task: () => undefined, routines: () => null, authors: null,
      withWriter: (_writer, work) => work(), tasks: () => [], openChat: () => undefined, threadRefusal: () => null });
    expect(host.justMe(session(BOB), { botId: "scout", name: "Kumquat" })).toMatchObject({ resultsThreadId: RESULTS_JUST_ME });
  });
});

it("keeps a shared routine handed over while that can't be saved, and saves it when the leave is asked again", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-handover-")), file = join(dir, "authors.json"), authors = createCloudRoutineAuthors(file);
  const host = createTeamRoutines({ team: true, privateTo: () => null, task: () => undefined, routines: () => ({ listRoutines: () => [routine({})], schedulerState: () => ({ unreadable: false }) }) as never, authors,
    withWriter: (_writer, work) => work(), tasks: () => [], openChat: () => undefined, threadRefusal: () => null });
  const leaving = () => host.leaving.routines().filter((one) => one.writer === bob).map((one) => one.id);
  authors.wrote("r1", bob);
  const saved = readFileSync(file);
  rmSync(file);
  mkdirSync(file);
  expect(() => host.leaving.handRoutine("r1", bob)).toThrow();
  expect([authors.writer("r1"), leaving()]).toEqual([CLOUD_NOBODY_KEY, ["r1"]]);
  rmSync(file, { recursive: true });
  writeFileSync(file, saved);
  host.leaving.handRoutine("r1", bob);
  expect([leaving(), createCloudRoutineAuthors(file).writer("r1")]).toEqual([[], CLOUD_NOBODY_KEY]);
  rmSync(dir, { recursive: true, force: true });
});
