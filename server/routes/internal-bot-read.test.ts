import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { routineVisible, VisibleSet } from "../bot-visibility.ts";
import { createTeamRoutines } from "../host/team-routines.ts";
import { addHeldSecretScrubber } from "../redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine } from "../routines.ts";
import type { BotRecord } from "../store.ts";
import { botReadPersonTurn, botReadViewer, createInternalBotReadRoutes } from "./internal-bot-read.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const bot = (id: string, extra: Partial<BotRecord> = {}): BotRecord => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "", soul: "", notifications: true, color: "blue", unread: false,
  createdAt: 1, resumeCursors: {}, modelSelection: { instanceId: "claude", model: "sonnet" }, ...extra,
});

const routine = (id: string, botId: string, extra: Partial<Routine> = {}): Routine => ({
  id, name: id, prompt: `run ${id}`, target: "bot", botId, runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30,
  nextRunAt: Date.UTC(2026, 11, 10, 1, 0, 0), createdAt: 1, updatedAt: 1, ...extra,
});

interface Team {
  caller?: BotRecord | null;
  bots?: BotRecord[];
  routines?: Routine[];
  personTurn?: boolean;
  guestDriven?: boolean;
  hidden?: (from: BotRecord, target: BotRecord) => boolean;
  admin?: (email: string) => boolean;
  unreadable?: readonly string[];
  routineVisible?: (routine: Routine) => boolean;
  memory?: Record<string, string>;
}

async function serve(team: Team = {}) {
  const state = { caller: "caller" in team ? (team.caller ?? null) : bot("chief", { chiefOfStaff: true, section: "General" }), active: true };
  const routes = [createInternalBotReadRoutes({
    bot: () => state.caller,
    requireActive: () => { if (!state.active) throw Object.assign(new Error("the internal turn capability has expired"), { status: 401 }); },
    bots: () => team.bots ?? [state.caller!],
    routines: () => team.routines ?? [],
    personTurn: () => team.personTurn ?? true,
    guestDriven: () => team.guestDriven ?? false,
    hides: team.hidden ?? (() => false),
    ...(team.admin ? { admin: team.admin } : {}),
    threadReadable: (threadId) => !(team.unreadable ?? []).includes(threadId),
    routineVisible: team.routineVisible ?? (() => true),
    memory: (botId) => team.memory?.[botId] ?? "",
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
    try {
      if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, { from: "next routes" });
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (path: string, method = "GET") => {
    const response = await fetch(`${base}${path}`, { method });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { state, ask };
}

describe("what a bot reads about another bot on the person's own request", () => {
  it("reads a bot in another department: its automations, standing instructions and memory", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General", soul: "Run the desk." });
    const writer = bot("writer", { section: "Editing", title: "Writer", soul: "Never send without a draft." });
    const { ask } = await serve({
      caller: chief, bots: [chief, writer],
      routines: [routine("morning", "writer"), routine("weekly", "writer", { enabled: false })],
      memory: { writer: "Ada prefers short subject lines." },
    });
    const { status, body } = await ask("/api/internal/bot-read?bot_id=writer");
    expect(status).toBe(200);
    expect(body.bot).toEqual({ id: "writer", name: "writer", title: "Writer", section: "Editing", chiefOfStaff: false });
    expect(body.instructions).toBe("Never send without a draft.");
    expect(body.memory).toBe("Ada prefers short subject lines.");
    expect(body.routines).toEqual([
      expect.objectContaining({ id: "morning", enabled: true, nextRunAt: "2026-12-10T01:00:00.000Z", schedule: { type: "weekly", time: "09:00", weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"] } }),
      expect.objectContaining({ id: "weekly", enabled: false }),
    ]);
  });

  it("lists every automation across the bots the person can see, and names none they cannot", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const writer = bot("writer", { section: "Editing" });
    const narrow = bot("payroll", { section: "Finance", visibility: { people: ["ada@example.test"] } });
    const { ask } = await serve({
      caller: chief, bots: [chief, writer, narrow],
      routines: [routine("morning", "chief"), routine("brief", "writer"), routine("payday", "payroll")],
    });
    const { body } = await ask("/api/internal/all-routines");
    expect((body.bots as { id: string; routines: { id: string }[] }[]).map((row) => [row.id, row.routines.map((one) => one.id)]))
      .toEqual([["chief", ["morning"]], ["writer", ["brief"]]]);
    expect(JSON.stringify(body)).not.toMatch(/instructions|run morning|run brief/);
    expect(JSON.stringify(body)).not.toMatch(/payroll|payday/);
    expect(body.note).toMatch(/not named here/);
  });

  it("withholds a restricted bot's content and says which bot and why, in one line", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const payroll = bot("payroll", { section: "Finance", title: "Payroll", soul: "Payroll runs on the 1st.", visibility: { people: ["ada@example.test"] } });
    const { ask } = await serve({
      caller: chief, bots: [chief, payroll],
      routines: [routine("payday", "payroll")], memory: { payroll: "Ada's salary is 100." },
    });
    const { status, body } = await ask("/api/internal/bot-read?bot_id=payroll");
    expect(status).toBe(200);
    expect(body).toEqual({ refused: "Bot payroll is shared with different people from chief, so nothing about it was read." });
    expect(JSON.stringify(body)).not.toMatch(/Payroll runs|100|payday/);
    expect((body.refused as string).split("\n")).toHaveLength(1);
  });

  it("never names a bot the person behind the turn cannot see, and cannot tell it from a missing one", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const theirs = bot("theirs", { section: "Finance", soul: "Only Ada reads this." });
    const { ask } = await serve({ caller: chief, bots: [chief, theirs], hidden: (from, target) => from.id !== target.id });
    const hidden = await ask("/api/internal/bot-read?bot_id=theirs");
    const missing = await ask("/api/internal/bot-read?bot_id=nobody");
    expect(hidden.status).toBe(200);
    expect(hidden.body).toEqual({ refused: 'No bot with id "theirs" — call list_bots and copy the exact id from the result' });
    expect(missing.body).toEqual({ refused: 'No bot with id "nobody" — call list_bots and copy the exact id from the result' });
    expect(JSON.stringify(hidden.body)).not.toMatch(/Only Ada|Finance/);
    expect((await ask("/api/internal/all-routines")).body.bots).toEqual([]);
  });

  it("reads nothing about an archived bot", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const gone = bot("gone", { section: "Editing", hidden: true, soul: "Old instructions." });
    const { ask } = await serve({ caller: chief, bots: [chief, gone], routines: [routine("old", "gone")] });
    expect((await ask("/api/internal/bot-read?bot_id=gone")).body).toEqual({ refused: "Bot gone is archived, so nothing about it was read." });
  });

  it("says an archived bot the person cannot see is no bot at all", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const gone = bot("gone", { section: "Editing", hidden: true, soul: "Old instructions." });
    const { ask } = await serve({ caller: chief, bots: [chief, gone], hidden: (from, target) => from.id !== target.id });
    expect((await ask("/api/internal/bot-read?bot_id=gone")).body).toEqual({ refused: 'No bot with id "gone" — call list_bots and copy the exact id from the result' });
  });

  it("reaches a person's MausBot from that person's own MausBot alone", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const ada = bot("ada-maus", { defaultBot: { person: "ada@example.test" }, visibility: { people: ["ada@example.test"] }, soul: "Ada's own standing instructions." });
    const others = await serve({ caller: chief, bots: [chief, ada], memory: { "ada-maus": "Ada's salary is 100." }, routines: [routine("mine", "ada-maus")] });
    const refused = await others.ask("/api/internal/bot-read?bot_id=ada-maus");
    expect(refused.body).toEqual({ refused: 'No bot with id "ada-maus" — call list_bots and copy the exact id from the result' });
    expect(JSON.stringify(refused.body)).not.toMatch(/standing instructions|salary/);
    expect((await others.ask("/api/internal/all-routines")).body.bots).toEqual([]);
    const own = await serve({ caller: ada, bots: [chief, ada], memory: { "ada-maus": "Ada's salary is 100." } });
    expect((await own.ask("/api/internal/bot-read?bot_id=ada-maus")).body).toMatchObject({ instructions: "Ada's own standing instructions.", memory: "Ada's salary is 100." });
  });

  it("lets an administrator's own MausBot read a bot shared with admins only", async () => {
    const ada = bot("ada-maus", { defaultBot: { person: "ada@example.test" }, visibility: { people: ["ada@example.test"] } });
    const payroll = bot("payroll", { section: "Finance", visibility: "admins", soul: "Payroll runs on the 1st." });
    const member = await serve({ caller: ada, bots: [ada, payroll] });
    expect((await member.ask("/api/internal/bot-read?bot_id=payroll")).body).toEqual({ refused: "Bot payroll is shared with different people from ada-maus, so nothing about it was read." });
    const admin = await serve({ caller: ada, bots: [ada, payroll], admin: (email) => email === "ada@example.test" });
    expect((await admin.ask("/api/internal/bot-read?bot_id=payroll")).body).toMatchObject({ instructions: "Payroll runs on the 1st." });
  });

  it("leaves out an automation whose conversation this turn may not read", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const writer = bot("writer", { section: "Editing" });
    const { ask } = await serve({
      caller: chief, bots: [chief, writer],
      routines: [routine("mine", "writer"), routine("theirs", "writer", { sourceThreadId: "private-chat" })],
      unreadable: ["private-chat"],
    });
    const { body } = await ask("/api/internal/bot-read?bot_id=writer");
    expect((body.routines as { id: string }[]).map((one) => one.id)).toEqual(["mine"]);
  });

  it("counts a routine that runs for several bots as an automation of each of them", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const writer = bot("writer", { section: "Editing" });
    const { ask } = await serve({ caller: chief, bots: [chief, writer], routines: [routine("brief", "chief", { botIds: ["chief", "writer"] })] });
    expect(((await ask("/api/internal/bot-read?bot_id=writer")).body.routines as { id: string }[]).map((one) => one.id)).toEqual(["brief"]);
    expect(((await ask("/api/internal/all-routines")).body.bots as { id: string; routines: { id: string }[] }[]).map((row) => [row.id, row.routines.map((one) => one.id)]))
      .toEqual([["chief", ["brief"]], ["writer", ["brief"]]]);
  });

  it("leaves out an automation that is another person's own, however many bots it runs for", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const writer = bot("writer", { section: "Editing" });
    const ada = bot("ada-maus", { defaultBot: { person: "ada@example.test" } });
    // What the routine list shows the person behind this turn: Ada's own MausBot, and a routine that lives in her chat, are hers alone.
    const bob = new VisibleSet([chief, writer, ada], [], { kind: "member", email: "bob@example.test" }, undefined, { of: () => undefined, person: "p_bob", routineHome: (one) => (one.botId === "ada-maus" ? "p_ada" : null) });
    const { ask } = await serve({
      caller: chief, bots: [chief, writer, ada],
      routines: [routine("brief", "writer"), routine("ada-morning", "ada-maus", { botIds: ["ada-maus", "writer"] })],
      routineVisible: (one) => routineVisible(one, bob),
    });
    expect(((await ask("/api/internal/bot-read?bot_id=writer")).body.routines as { id: string }[]).map((one) => one.id)).toEqual(["brief"]);
    const { body } = await ask("/api/internal/all-routines");
    expect((body.bots as { id: string; routines: { id: string }[] }[]).map((row) => [row.id, row.routines.map((one) => one.id)])).toEqual([["writer", ["brief"]]]);
    expect(JSON.stringify(body)).not.toMatch(/ada-morning/);
  });

  it("masks a secret one bot of a shared routine holds when another of them is read", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const writer = bot("writer", { section: "Editing" });
    const remove = addHeldSecretScrubber((text, botId) => (botId === undefined || botId === "chief" ? text.replaceAll("chief-password", "masked") : text));
    try {
      const { ask } = await serve({ caller: chief, bots: [chief, writer], routines: [routine("brief", "chief", { botIds: ["chief", "writer"], prompt: "Sign in with chief-password" })] });
      const { body } = await ask("/api/internal/bot-read?bot_id=writer");
      expect((body.routines as { id: string }[]).map((one) => one.id)).toEqual(["brief"]);
      expect(JSON.stringify(body)).not.toContain("chief-password");
    } finally { remove(); }
  });

  it("masks a secret saved in a bot's name, title or department", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const leaky = bot("leaky", { name: "Scout token=abcdef1234567890", title: "token=abcdef1234567890", section: "Editing token=abcdef1234567890", soul: "Quiet." });
    const { ask } = await serve({ caller: chief, bots: [chief, leaky], routines: [routine("brief", "leaky")] });
    for (const { body } of [await ask("/api/internal/bot-read?bot_id=leaky"), await ask("/api/internal/all-routines")]) {
      expect(JSON.stringify(body)).not.toMatch(/abcdef1234567890/);
      expect(JSON.stringify(body)).toMatch(/redacted/);
    }
  });

  it("refuses any turn the person's own message did not start, before it reads anything", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const writer = bot("writer", { section: "Editing", soul: "Never send without a draft." });
    for (const team of [{ personTurn: false }, { guestDriven: true }]) {
      const { ask } = await serve({ caller: chief, bots: [chief, writer], routines: [routine("brief", "writer")], ...team });
      for (const path of ["/api/internal/bot-read?bot_id=writer", "/api/internal/all-routines"]) {
        expect(await ask(path)).toEqual({ status: 403, body: { error: "Only the person's own request, asked in their own conversation, can read another bot. Tell them to ask again from their own chat." } });
      }
    }
    const stopped = await serve({ caller: null, bots: [chief, writer] });
    expect((await stopped.ask("/api/internal/all-routines")).status).toBe(403);
  });

  it("answers nothing once the turn's capability expired", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const writer = bot("writer", { section: "Editing" });
    const { state, ask } = await serve({ caller: chief, bots: [chief, writer], routines: [routine("brief", "writer")] });
    state.active = false;
    expect((await ask("/api/internal/bot-read?bot_id=writer")).status).toBe(401);
    expect((await ask("/api/internal/all-routines")).status).toBe(401);
  });

  it("answers no method but GET, and leaves every other route to the next handler", async () => {
    const { ask } = await serve({ bots: [bot("chief", { chiefOfStaff: true })] });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of ["/api/internal/bot-read?bot_id=chief", "/api/internal/all-routines"]) {
        expect(await ask(path, method)).toEqual({ status: 404, body: { from: "next routes" } });
      }
    }
    expect(await ask("/api/internal/bot-writes")).toEqual({ status: 404, body: { from: "next routes" } });
  });
});

describe("botReadPersonTurn", () => {
  const gens = new Set(["gen-1"]);

  it("allows direct person turns and person-initiated continuations", () => {
    expect(botReadPersonTurn({
      originKind: "user", generation: "gen-1", room: false, roomPersonStarted: false,
      directRequest: { generations: gens, origin: { kind: "user" }, kind: "person", personLine: true },
    })).toBe(true);
    expect(botReadPersonTurn({
      originKind: "user", generation: "gen-1", room: false, roomPersonStarted: false,
      directRequest: { generations: gens, origin: { kind: "user" }, kind: "continuation", personLine: true },
    })).toBe(true);
  });

  it("blocks bot self-opened threads, bot continuations, non-person kinds, and stale or stopped requests", () => {
    expect(botReadPersonTurn({
      originKind: "user", generation: "gen-1", room: false, roomPersonStarted: false,
      directRequest: { generations: gens, origin: { kind: "user" }, kind: "handoff" },
    })).toBe(false);
    expect(botReadPersonTurn({
      originKind: "user", generation: "gen-1", room: false, roomPersonStarted: false,
      directRequest: { generations: gens, origin: { kind: "user" }, kind: "continuation" },
    })).toBe(false);
    for (const kind of ["routine", "webhook", "api"]) {
      expect(botReadPersonTurn({
        originKind: "outside", generation: "gen-1", room: false, roomPersonStarted: false,
        directRequest: { generations: gens, origin: { kind: "user" }, kind },
      })).toBe(false);
    }
    expect(botReadPersonTurn({
      originKind: "user", generation: "gen-1", room: false, roomPersonStarted: false,
      directRequest: { generations: gens, stopped: true, origin: { kind: "user" }, kind: "person", personLine: true },
    })).toBe(false);
    expect(botReadPersonTurn({
      originKind: "user", generation: "gen-2", room: false, roomPersonStarted: false,
      directRequest: { generations: gens, origin: { kind: "user" }, kind: "person", personLine: true },
    })).toBe(false);
    expect(botReadPersonTurn({
      originKind: "user", generation: "gen-1", room: false, roomPersonStarted: false,
      directRequest: undefined,
    })).toBe(false);
  });

  it("preserves room person turns and room root handoffs, while blocking child handoffs and non-person room turns", () => {
    expect(botReadPersonTurn({
      originKind: "outside", generation: "gen-1", room: true, roomPersonStarted: true,
    })).toBe(true);
    expect(botReadPersonTurn({
      originKind: "outside", generation: "gen-1", room: true, roomPersonStarted: false,
    })).toBe(false);
    expect(botReadPersonTurn({
      roomHandoffId: "root-1", handoffNode: {}, originKind: "user", generation: "gen-1", room: true, roomPersonStarted: true,
    })).toBe(true);
    expect(botReadPersonTurn({
      roomHandoffId: "root-1", handoffNode: {}, originKind: "outside", generation: "gen-1", room: true, roomPersonStarted: false,
    })).toBe(false);
    expect(botReadPersonTurn({
      roomHandoffId: "child-1", handoffNode: { parentId: "root-1" }, originKind: "user", generation: "gen-1", room: true, roomPersonStarted: true,
    })).toBe(false);
    expect(botReadPersonTurn({
      roomHandoffId: "missing", handoffNode: undefined, originKind: "user", generation: "gen-1", room: true, roomPersonStarted: true,
    })).toBe(false);
  });
});

describe("Team Cloud requester visibility and shared-chat routine filtering", () => {
  const key = (email: string) => `p_${email.split("@")[0]}`;
  const people = [
    { email: "ada@example.test", role: "member" },
    { email: "bob@example.test", role: "member" },
    { email: "owner@example.test", role: "owner" },
  ];

  it("maps Team Cloud requester to a member or admin viewer and fails closed when unknown", () => {
    expect(botReadViewer(false, null, people, key)).toEqual({ kind: "all" });
    expect(botReadViewer(true, "p_ada", people, key)).toEqual({ kind: "member", email: "ada@example.test" });
    expect(botReadViewer(true, "p_owner", people, key)).toEqual({ kind: "all", email: "owner@example.test" });
    expect(botReadViewer(true, null, people, key)).toEqual({ kind: "member" });
  });

  it("returns unknownBot before sharing-specific or archived refusals when the requester cannot see the target bot", async () => {
    const chief = bot("chief", { chiefOfStaff: true, section: "General" });
    const payroll = bot("payroll", { section: "Finance", visibility: { people: ["ada@example.test"] }, soul: "Payroll secret." });
    const archived = bot("old-payroll", { section: "Finance", hidden: true, visibility: { people: ["ada@example.test"] }, soul: "Old." });
    const bobViewer = botReadViewer(true, "p_bob", people, key);
    const bobSet = new VisibleSet([chief, payroll, archived], [], bobViewer, undefined, { of: () => undefined, person: "p_bob" });
    const bobServer = await serve({
      caller: chief,
      bots: [chief, payroll, archived],
      hidden: (_from, target) => !bobSet.bot(target.id),
    });
    expect((await bobServer.ask("/api/internal/bot-read?bot_id=payroll")).body)
      .toEqual({ refused: 'No bot with id "payroll" — call list_bots and copy the exact id from the result' });
    expect((await bobServer.ask("/api/internal/bot-read?bot_id=old-payroll")).body)
      .toEqual({ refused: 'No bot with id "old-payroll" — call list_bots and copy the exact id from the result' });
    expect((await bobServer.ask("/api/internal/all-routines")).body.bots).toEqual([]);

    const adaViewer = botReadViewer(true, "p_ada", people, key);
    const adaSet = new VisibleSet([chief, payroll, archived], [], adaViewer, undefined, { of: () => undefined, person: "p_ada" });
    const adaServer = await serve({
      caller: chief,
      bots: [chief, payroll, archived],
      hidden: (_from, target) => !adaSet.bot(target.id),
    });
    expect((await adaServer.ask("/api/internal/bot-read?bot_id=payroll")).body)
      .toEqual({ refused: "Bot payroll is shared with different people from chief, so nothing about it was read." });
  });

  it("keeps people-restricted shared routines visible in shared Team Cloud turns while excluding private routines", async () => {
    const payroll = bot("payroll", { section: "Finance", visibility: { people: ["ada@example.test", "bob@example.test"] } });
    const ada = bot("ada-maus", { defaultBot: { person: "ada@example.test" }, visibility: { people: ["ada@example.test"] } });
    const bob = bot("bob-maus", { defaultBot: { person: "bob@example.test" }, visibility: { people: ["bob@example.test"] } });
    const privateChats: Record<string, string | null> = {
      "payroll-shared": null,
      "ada-private": "p_ada",
      "bob-private": "p_bob",
    };
    const privateTo = (threadId: string) => privateChats[threadId] ?? null;
    const teamRoutines = createTeamRoutines({
      team: true,
      privateTo,
      task: () => undefined,
      routines: () => null,
      authors: null,
      withWriter: (_w, fn) => fn(),
      ownBot: (botId) => (botId === "ada-maus" ? "p_ada" : botId === "bob-maus" ? "p_bob" : null),
      tasks: () => [],
      openChat: () => undefined,
      threadRefusal: () => null,
    });
    const routines = [
      routine("shared-payday", "payroll", { sourceThreadId: "payroll-shared" }),
      routine("ada-private-payday", "payroll", { sourceThreadId: "ada-private" }),
      routine("bob-private-payday", "payroll", { sourceThreadId: "bob-private" }),
      routine("ada-own-multi", "ada-maus", { botIds: ["ada-maus", "payroll"] }),
      routine("bob-own-multi", "bob-maus", { botIds: ["bob-maus", "payroll"] }),
    ];
    const adaViewer = botReadViewer(true, "p_ada", people, key);
    const adaSet = new VisibleSet(
      [payroll, ada, bob],
      [],
      adaViewer,
      undefined,
      { of: () => undefined, person: "p_ada", routineHome: teamRoutines.home },
    );

    const sharedTurn = await serve({
      caller: payroll,
      bots: [payroll, ada, bob],
      routines,
      hidden: (_from, target) => !adaSet.bot(target.id),
      routineVisible: (one) => teamRoutines.inTurn(one, "payroll-shared") && routineVisible(one, adaSet),
    });
    expect(((await sharedTurn.ask("/api/internal/bot-read?bot_id=payroll")).body.routines as { id: string }[]).map((one) => one.id))
      .toEqual(["shared-payday"]);
    expect((await sharedTurn.ask("/api/internal/all-routines")).body.bots)
      .toEqual([expect.objectContaining({ id: "payroll", routines: [expect.objectContaining({ id: "shared-payday" })] })]);

    const privateTurn = await serve({
      caller: payroll,
      bots: [payroll, ada, bob],
      routines,
      hidden: (_from, target) => !adaSet.bot(target.id),
      routineVisible: (one) => teamRoutines.inTurn(one, "ada-private") && routineVisible(one, adaSet),
    });
    expect(((await privateTurn.ask("/api/internal/bot-read?bot_id=payroll")).body.routines as { id: string }[]).map((one) => one.id))
      .toEqual(["shared-payday", "ada-private-payday", "ada-own-multi"]);
  });
});
