// One bot moving between three places of one person's: this computer, a server of their own and My Cloud, each with its
// own bot-moves keeper (bot-moves.ts), and the test standing in for the app's main process that runs the move.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { peerKey } from "./bot-link/protocol.ts";
import { arrivalMark, botMoveRefusal, COMPUTER_TEAM_PREFIX, createBotMoves, MY_CLOUD_TEAM, NOT_ONE_OWNER, personalTeam, serverTeam, SERVER_TEAM_PREFIX } from "./bot-moves.ts";
import { arrivalsFile } from "./move-back.ts";
import type { BotRecord } from "./store.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const MINUTE = 60_000;
const GARAGE_ID = "5b0c7f0e-6d0f-4a51-9d3b-1f6f1f3c2a10";
const TEAMS = {
  computer: { id: `${COMPUTER_TEAM_PREFIX}inst-1`, name: "MacBook Air" },
  server: { id: `${SERVER_TEAM_PREFIX}s${peerKey(GARAGE_ID)}`, name: "Garage server" },
  cloud: { id: MY_CLOUD_TEAM, name: "My Cloud" },
};
type Kind = keyof typeof TEAMS;
const KINDS: Kind[] = ["computer", "server", "cloud"];
const ACME = { id: "0b6f8e52-9d6c-4f0e-8f43-2f0c3cf8c1d2", name: "Acme" };

/** One place's server, with Scout live there or not there at all, its routine, webhook and app event. */
function place(kind: Kind, { scout = "none" as "live" | "none", takesMove = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-move-places-"));
  dirs.push(dir);
  let clock = 10 * MINUTE;
  const open = { takesMove };
  const bots = new Map<string, Record<string, any>>();
  if (scout === "live") bots.set("scout", { id: "scout", name: "Scout", mcpServers: ["notes"] });
  const routines = [{ id: "brief", name: "Morning brief", botId: "scout", enabled: scout === "live" }];
  const hooks = [{ id: "orders", name: "Orders", botId: "scout", enabled: false }];
  const events = [{ id: "mail", name: "New mail", botId: "scout", enabled: false }];
  const removed: string[] = [], landed: string[] = [];
  const deps = {
    store: { bot: (id: string) => (bots.get(id) as unknown as BotRecord) ?? null, patchBot: (id: string, patch: object) => Object.assign(bots.get(id)!, patch) as unknown as BotRecord,
      get bots() { return [...bots.values()] as unknown as BotRecord[]; } },
    routines: () => ({ listRoutines: () => routines as never, update: (id: string, patch: { enabled?: boolean }) => Object.assign(routines.find((routine) => routine.id === id)!, patch) as never,
      removeForBot: (botId: string) => { removed.push(botId); } }),
    webhooks: () => ({ list: () => hooks as never, update: (id: string, patch: unknown) => Object.assign(hooks.find((hook) => hook.id === id)!, patch as object) as never }),
    appEvents: () => ({ list: () => events as never, update: async (id: string, patch: unknown) => Object.assign(events.find((event) => event.id === id)!, patch as object) as never }),
    waits: () => null, busy: () => false, now: () => clock, selfKind: kind, takesMove: () => open.takesMove,
    ...(kind === "server" ? { self: GARAGE_ID } : {}),
    mcp: () => ({ all: ["notes", "shell", "docs"], command: ["notes", "shell"] }),
    arrivals: arrivalsFile(dir), landed: (id: string) => { landed.push(id); },
  };
  /** The move makes the bot here, held from its first write (POST /api/bots `arriving`). */
  const arrive = (from: { id: string; name: string }) => { bots.set("scout", { id: "scout", name: "Scout", hidden: true, mcpServers: ["notes", "shell"], movedTo: arrivalMark(from, clock) }); };
  return { kind, landed, team: TEAMS[kind], moves: createBotMoves(deps), bots, routines, hooks, events, removed, open, arrive, tick: (ms: number) => { clock += ms; }, again: () => createBotMoves(deps) };
}
type Place = ReturnType<typeof place>;
const scoutOf = (at: Place) => at.bots.get("scout");
const live = (at: Place) => { const bot = scoutOf(at); return Boolean(bot) && !bot!.movedTo && bot!.hidden !== true && botMoveRefusal(bot as never) === null; };

describe("a server of the person's own as a place a bot moves to and from", () => {
  it("is named by `place-` and its place key, exactly; nothing else that begins so is a place of the person's own", () => {
    expect(TEAMS.server.id).toMatch(/^place-s[0-9a-f]{8}$/);
    expect([serverTeam(TEAMS.server.id), personalTeam(TEAMS.server.id)]).toEqual([true, true]);
    for (const id of ["place-", "place-s", "place-s0a1b2c3", "place-s0a1b2c3d4", "place-s0A1B2C3D", "place-cloud", "place-x0a1b2c3d", "xplace-s0a1b2c3d", "place-s0a1b2c3d-x", ACME.id]) {
      expect([id, personalTeam(id)]).toEqual([id, false]);
    }
  });

  it("a bot that went to a server keeps its routines here, off, and comes back as it was if that server is gone", async () => {
    const laptop = place("computer", { scout: "live" });
    expect(await laptop.moves.hold("scout", TEAMS.server)).toMatchObject({ movedTo: { team: TEAMS.server, state: "moving", held: ["routine:brief"] } });
    expect(laptop.moves.moved("scout", TEAMS.server)).toMatchObject({ movedTo: { team: TEAMS.server, state: "moved" } });
    expect([laptop.removed, laptop.routines[0]!.enabled], "kept, off").toEqual([[], false]);
    expect(botMoveRefusal(scoutOf(laptop) as never)).toBe("Scout lives in Garage server now.");
    expect(laptop.moves.back("scout", TEAMS.cloud)).toMatchObject({ refused: expect.any(String) });
    expect(laptop.moves.back("scout", TEAMS.server)).toEqual({ released: true });
    expect(live(laptop)).toBe(true);
  });

  it("a move lets go of the hold it took itself, never of another move's or of a line, also of holds from before it could say which", async () => {
    const outbound = { team: TEAMS.cloud.id, back: false }, toServer = { team: TEAMS.server.id, back: false };
    const laptop = place("computer", { scout: "live" });
    await laptop.moves.hold("scout", TEAMS.server);
    expect(await laptop.moves.release("scout", outbound)).toEqual({ released: true });
    expect([live(laptop), laptop.moves.state("scout")?.movedTo], "the server's move still holds it").toEqual([false, expect.objectContaining({ team: TEAMS.server, state: "moving" })]);
    expect(await laptop.moves.release("scout", { ...toServer, back: true }), "nor one that would bring it back from there").toEqual({ released: true });
    expect(live(laptop)).toBe(false);
    await laptop.moves.release("scout", toServer);
    expect([live(laptop), laptop.routines[0]!.enabled]).toEqual([true, true]);

    // It went there: the line stays, whoever cleans up.
    await laptop.moves.hold("scout", TEAMS.server);
    laptop.moves.moved("scout", TEAMS.server);
    expect(await laptop.moves.release("scout", outbound)).toEqual({ released: true });
    expect(await laptop.moves.release("scout", toServer), "past its switch it only goes forward").toMatchObject({ refused: expect.any(String) });
    await laptop.moves.hold("scout", TEAMS.server, { back: true });
    await laptop.moves.release("scout", toServer);
    expect(laptop.moves.state("scout")?.movedTo, "it is coming back, and the move that took it away does not end that").toMatchObject({ back: true });
    await laptop.moves.release("scout", { ...toServer, back: true });
    expect(laptop.moves.state("scout")?.movedTo).toMatchObject({ team: TEAMS.server, state: "moved" });
    expect(live(laptop)).toBe(false);
  });

  it("a server's hold of a bot leaving it lapses after 30 minutes unless renewed; one a computer's own app asks for never does, to a server either", async () => {
    const garage = place("server", { scout: "live" });
    expect(await garage.moves.hold("scout", TEAMS.computer, { lapse: true })).toMatchObject({ movedTo: { lapseAt: 40 * MINUTE } });
    garage.tick(29 * MINUTE);
    expect(await garage.moves.sweep()).toEqual([]);
    expect((await garage.moves.hold("scout", TEAMS.computer, { lapse: true }) as { movedTo: { lapseAt: number } }).movedTo.lapseAt, "renewed").toBe(69 * MINUTE);
    garage.tick(31 * MINUTE);
    expect(garage.moves.moved("scout", TEAMS.computer), "past its time it no longer holds, swept or not").toEqual({ refused: "This bot is not moving to that team." });
    expect(await garage.moves.sweep()).toEqual(["scout"]);
    expect([live(garage), garage.routines[0]!.enabled], "working on the server again, its routine back on").toEqual([true, true]);

    const unasked = place("server", { scout: "live" });
    await unasked.moves.hold("scout", TEAMS.computer);
    unasked.tick(10 * 60 * MINUTE);
    expect(await unasked.moves.sweep(), "a hold that did not ask to lapse holds").toEqual([]);

    const laptop = place("computer", { scout: "live" });
    expect((await laptop.moves.hold("scout", TEAMS.server) as { movedTo: object }).movedTo).not.toHaveProperty("lapseAt");
    laptop.tick(10 * 60 * MINUTE);
    expect([await laptop.moves.sweep(), live(laptop)]).toEqual([[], false]);
    expect(laptop.moves.moved("scout", TEAMS.server), "the late switch still lands").toMatchObject({ movedTo: { state: "moved" } });

    const coming = place("server");
    coming.arrive(TEAMS.computer);
    expect((await coming.moves.hold("scout", TEAMS.computer, { back: true, lapse: true }) as { movedTo: object }).movedTo, "a returning hold never lapses, on a server either").not.toHaveProperty("lapseAt");
    coming.tick(10 * 60 * MINUTE);
    expect(await coming.moves.sweep()).toEqual([]);
  });

  it("arrives on a server as on a computer: routines on, webhooks, app events and command MCP servers new there off", async () => {
    const garage = place("server");
    garage.arrive(TEAMS.computer);
    expect(live(garage), "held from its first write").toBe(false);
    expect(garage.landed).toEqual([]);
    const arrived = await garage.moves.arrived("scout", TEAMS.computer, ["routine:brief", "webhook:orders", "app-event:mail"]);
    expect(garage.landed).toEqual(["scout"]);
    expect(arrived).toMatchObject({ arrived: { place: "server", from: TEAMS.computer, on: { routines: [{ id: "brief", name: "Morning brief" }], webhooks: [], appEvents: [] },
      offHere: { webhooks: [{ id: "orders", name: "Orders" }], appEvents: [{ id: "mail", name: "New mail" }], mcpServers: ["notes", "shell"] } } });
    expect([live(garage), garage.routines[0]!.enabled, garage.hooks[0]!.enabled, garage.events[0]!.enabled, scoutOf(garage)!.mcpServers]).toEqual([true, true, false, false, []]);
  });

  it("never holds a bot for a move to the place it is in", async () => {
    const garage = place("server", { scout: "live" });
    expect(await garage.moves.hold("scout", TEAMS.server)).toEqual({ refused: "A bot does not move to the place it is in." });
    expect(garage.moves.arrivalRefusal(TEAMS.server.id)).toBe("A bot does not move to the place it is in.");
    expect(live(garage)).toBe(true);
  });

  it("takes part in a move only while nobody else can sign in, read at every ask; My Cloud takes a computer's bot as before, and a server's only while it is the person's alone", () => {
    for (const kind of ["computer", "server"] as const) {
      const here = place(kind, { takesMove: false });
      expect([here.moves.refusal(), here.moves.arrivalRefusal(TEAMS.cloud.id), here.moves.arrivalRefusal(kind === "server" ? TEAMS.computer.id : TEAMS.server.id)]).toEqual([NOT_ONE_OWNER, NOT_ONE_OWNER, NOT_ONE_OWNER]);
      here.open.takesMove = true;
      expect([here.moves.refusal(), here.moves.arrivalRefusal(TEAMS.cloud.id)]).toEqual([null, null]);
    }
    const cloud = place("cloud", { takesMove: false });
    expect([cloud.moves.arrivalRefusal(TEAMS.computer.id), cloud.moves.arrivalRefusal(TEAMS.server.id), cloud.moves.refusal()]).toEqual([null, NOT_ONE_OWNER, NOT_ONE_OWNER]);
    cloud.open.takesMove = true;
    expect([cloud.moves.arrivalRefusal(TEAMS.computer.id), cloud.moves.arrivalRefusal(TEAMS.server.id), cloud.moves.refusal()]).toEqual([null, null, null]);
    const bare = createBotMoves({ store: { bot: () => null, patchBot: () => null }, routines: () => null, webhooks: () => null, appEvents: () => null, waits: () => null, busy: () => false });
    expect(bare.refusal(), "a place that was never told it is one person's takes none").toBe(NOT_ONE_OWNER);
  });
});

describe("pointing a line at where its bot lives now", () => {
  const HOME = { id: `${COMPUTER_TEAM_PREFIX}inst-2`, name: "Mac mini" };
  /** This computer, after Scout went from it to the server. */
  async function left() {
    const laptop = place("computer", { scout: "live" });
    await laptop.moves.hold("scout", TEAMS.server);
    laptop.moves.moved("scout", TEAMS.server);
    return laptop;
  }

  it("names the new place and keeps the rest of the line; asked again, the same; a returning hold from there then takes it", async () => {
    const laptop = await left();
    const before = { ...scoutOf(laptop)!.movedTo };
    expect(await laptop.moves.hold("scout", TEAMS.cloud, { back: true }), "the stale line refuses a return from where the bot lives now").toEqual({ refused: "Scout lives in Garage server now." });
    expect(laptop.moves.repoint("scout", TEAMS.server.id, TEAMS.cloud)).toEqual({ movedTo: { ...before, team: TEAMS.cloud } });
    expect(scoutOf(laptop)).toMatchObject({ hidden: true, movedTo: { team: TEAMS.cloud, state: "moved", held: ["routine:brief"] } });
    expect(laptop.moves.repoint("scout", TEAMS.server.id, TEAMS.cloud), "asked again").toEqual({ movedTo: { ...before, team: TEAMS.cloud } });
    expect([live(laptop), laptop.routines[0]!.enabled, laptop.removed], "still only a line").toEqual([false, false, []]);
    expect(await laptop.moves.hold("scout", TEAMS.cloud, { back: true })).toMatchObject({ movedTo: { team: TEAMS.cloud, back: true } });
  });

  it("refuses a pointer that arrives late, after the line was pointed on", async () => {
    const laptop = await left();
    laptop.moves.repoint("scout", TEAMS.server.id, TEAMS.cloud);
    laptop.moves.repoint("scout", TEAMS.cloud.id, HOME);
    expect(laptop.moves.repoint("scout", TEAMS.server.id, TEAMS.cloud), "the older pointer, replayed").toEqual({ refused: "Scout lives in Mac mini now." });
    expect(scoutOf(laptop)!.movedTo.team).toEqual(HOME);
  });

  it("only a line that says where the bot lives: never a live bot, a hold, a bot coming back, a bot that went into a team, or a place that is no place of the person's", async () => {
    const liveHere = place("computer", { scout: "live" });
    expect(liveHere.moves.repoint("scout", TEAMS.server.id, TEAMS.cloud)).toEqual({ refused: "Scout is not a line that says where it lives." });
    expect(live(liveHere)).toBe(true);
    expect(liveHere.moves.repoint("nobody", TEAMS.server.id, TEAMS.cloud)).toEqual({ refused: "This bot is no longer here." });

    const held = place("computer", { scout: "live" });
    await held.moves.hold("scout", TEAMS.server);
    expect(held.moves.repoint("scout", TEAMS.server.id, TEAMS.cloud), "a hold is not a line").toEqual({ refused: "Scout is not a line that says where it lives." });
    expect(scoutOf(held)!.movedTo).toMatchObject({ team: TEAMS.server, state: "moving" });

    const coming = await left();
    await coming.moves.hold("scout", TEAMS.server, { back: true });
    expect(coming.moves.repoint("scout", TEAMS.server.id, TEAMS.cloud), "a bot coming back").toEqual({ refused: "Scout is not a line that says where it lives." });
    expect(scoutOf(coming)!.movedTo).toMatchObject({ team: TEAMS.server, back: true });

    const inTeam = place("cloud", { scout: "live" });
    await inTeam.moves.hold("scout", ACME);
    inTeam.moves.moved("scout", ACME);
    expect(inTeam.moves.repoint("scout", ACME.id, TEAMS.server), "its routines are gone from here: it never comes back by a pointer").toEqual({ refused: "A line is pointed only at another place of your own." });

    const line = await left();
    expect(line.moves.repoint("scout", TEAMS.server.id, ACME), "never into a team").toEqual({ refused: "A line is pointed only at another place of your own." });
    expect(scoutOf(line)!.movedTo.team).toEqual(TEAMS.server);

    const garage = place("server", { scout: "live" });
    await garage.moves.hold("scout", TEAMS.computer);
    garage.moves.moved("scout", TEAMS.computer);
    expect(garage.moves.repoint("scout", TEAMS.computer.id, TEAMS.server), "never at the place the line is in").toEqual({ refused: "A line is pointed only at another place of your own." });
  });
});

// The invariant (bot-moves.ts, top) over three places: in any order of the steps a move runs, lapses, crashes and stopped
// tries, the bot is never live in two of them; it is live in none only while a move holds it; a move past its first
// switch only goes forward; and a try after all of it ends with the bot live where it went, every other place a line
// that names that place. The side whose hold can lapse switches first: a server, My Cloud, and a computer that another
// computer moves the bot from. A computer's own app holds without a lapse, and the place it goes to switches first.
it("the invariant, three places: one live copy at every point of any sequence of moves, lapses, crashes and stopped tries", async () => {
  const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (let seed = 1; seed <= 200; seed++) {
    const next = random(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
    const start = pick(KINDS);
    const places = Object.fromEntries(KINDS.map((kind) => [kind, place(kind, { scout: kind === start ? "live" : "none" })])) as Record<Kind, Place>;
    const keepers = Object.fromEntries(KINDS.map((kind) => [kind, places[kind].moves])) as Record<Kind, Place["moves"]>;
    type Phase = "begin" | "freeze" | "copy" | "check" | "switch1" | "switch2" | "repoint";
    const journal = { from: start, to: pick(KINDS.filter((kind) => kind !== start)), phase: "begin" as Phase, at: 0, on: [] as string[], sourceFirst: true, trips: 0 };
    const said = () => `seed ${seed}: ${JSON.stringify(journal)}`;
    const holdFrom = async () => {
      const answer = await keepers[journal.from].hold("scout", TEAMS[journal.to], { lapse: journal.sourceFirst }) as { movedTo: { at: number; held?: string[] } };
      expect(answer.movedTo, said()).toBeTruthy();
      const fresh = answer.movedTo.at !== journal.at;
      Object.assign(journal, { at: answer.movedTo.at, on: answer.movedTo.held ?? [] });
      return fresh;
    };
    const leave = () => keepers[journal.from].moved("scout", TEAMS[journal.to]);
    const land = () => keepers[journal.to].arrived("scout", TEAMS[journal.from], journal.on);
    const step = async () => {
      const { from, to } = journal;
      if (journal.phase === "begin") {
        if (!scoutOf(places[to])) places[to].arrive(TEAMS[from]);
        expect(await keepers[to].hold("scout", TEAMS[from], { back: true }), said()).toHaveProperty("movedTo");
        Object.assign(journal, { phase: "freeze", sourceFirst: from !== "computer" || next() < 0.5 });
      } else if (journal.phase === "freeze") { await holdFrom(); journal.phase = "copy"; }
      else if (journal.phase === "copy") { scoutOf(places[to])!.title = `copied from ${from}`; journal.phase = "check"; }
      // The renewal a move makes before it switches: a new `at` means the bot worked meanwhile, so it copies again.
      else if (journal.phase === "check") journal.phase = await holdFrom() ? "copy" : "switch1";
      else if (journal.phase === "switch1") {
        const first = journal.sourceFirst ? leave() : await land();
        if ("refused" in first) { expect(journal.sourceFirst && !keepers[from].state("scout")!.holding, `${said()}: ${first.refused}`).toBe(true); journal.phase = "freeze"; }
        else journal.phase = "switch2";
      } else if (journal.phase === "switch2") {
        expect(journal.sourceFirst ? await land() : leave(), said()).not.toHaveProperty("refused");
        journal.phase = "repoint";
      } else {
        // The place that took no part still names the place the bot left, if it ever held it.
        const third = KINDS.find((kind) => kind !== from && kind !== to)!;
        if (scoutOf(places[third])) expect(keepers[third].repoint("scout", TEAMS[from].id, TEAMS[to]), said()).toHaveProperty("movedTo");
        Object.assign(journal, { from: to, to: pick(KINDS.filter((kind) => kind !== to)), phase: "begin", at: 0, on: [], trips: journal.trips + 1 });
      }
    };
    const check = (event: string) => {
      const count = KINDS.filter((kind) => live(places[kind])).length;
      const between = journal.phase === "begin" || journal.phase === "repoint";
      expect(count <= 1 && (count === 1 || !between), `${said()} after ${event}: ${count} live`).toBe(true);
      if (journal.phase === "repoint") expect(live(places[journal.to]), `${said()} after ${event}`).toBe(true);
      // Past the first switch nothing brings it back to the place it left.
      if (journal.phase === "switch2" && journal.sourceFirst) expect(live(places[journal.from]), `${said()} after ${event}`).toBe(false);
      for (const kind of KINDS) expect(places[kind].removed, `${said()}: a place of the person's own keeps the bot's routines`).toEqual([]);
    };
    for (let event = 0; event < 60; event++) {
      const roll = next();
      if (roll < 0.6) { await step(); check("a step"); }
      else if (roll < 0.75) { for (const kind of KINDS) { places[kind].tick(31 * MINUTE); await keepers[kind].sweep(); } check("a lapse"); }
      else if (roll < 0.87) { for (const kind of KINDS) keepers[kind] = places[kind].again(); check("a crash"); }
      else if (journal.phase === "switch2" && journal.sourceFirst) {
        // A stop asked for after the first switch changes nothing: the bot's line where it left is never let go of.
        expect(await keepers[journal.from].release("scout"), said()).toHaveProperty("refused");
        check("a stop asked for too late");
      } else if (!["switch1", "switch2", "repoint"].includes(journal.phase)) {
        await keepers[journal.from].release("scout"); await keepers[journal.to].release("scout");
        journal.phase = "begin"; check("a stopped try");
      }
    }
    // Whatever happened, the next try finishes: the bot is live where it was going, and every other place that has it
    // names that place.
    const trips = journal.trips, going = journal.to;
    for (let guard = 0; journal.trips === trips && guard < 14; guard++) { await step(); check("the last try"); }
    expect(journal.trips, said()).toBe(trips + 1);
    expect(KINDS.filter((kind) => live(places[kind])), said()).toEqual([going]);
    for (const kind of KINDS) if (kind !== going && scoutOf(places[kind])) expect(scoutOf(places[kind]), `${said()}: ${kind}`).toMatchObject({ hidden: true, movedTo: { state: "moved", team: TEAMS[going] } });
  }
}, hostTimeout(60_000));
