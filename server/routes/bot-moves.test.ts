// POST /api/bot-moves/:bot on each kind of place: the place states a move with a server of the person's own asks with,
// who may ask them, and what a place that does not know them answers.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { arrivalMark, createBotMoves, NOT_ONE_OWNER } from "../bot-moves.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { createBotMoveRoutes } from "./bot-moves.ts";
import { PASS, type RouteContext } from "./table.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const LAPTOP = { id: "computer-inst-1", name: "MacBook Air" };
const GARAGE = { id: "place-s0a1b2c3d", name: "Garage server" };
const MY_CLOUD = { id: "my-cloud", name: "My Cloud" };
const ACME = { id: "0b6f8e52-9d6c-4f0e-8f43-2f0c3cf8c1d2", name: "Acme" };
const OWNER = { kind: "session", scopes: ["admin"], owner: true } as unknown as RequestAuth;
/** The computer's own app; OWNER on a computer is another computer of the person's. */
const APP = { kind: "loopback", owner: true } as unknown as RequestAuth;
const ADMIN = { kind: "session", scopes: ["admin"] } as unknown as RequestAuth;

function fixture(selfKind: "computer" | "server" | "cloud", { takesMove = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-move-routes-"));
  dirs.push(dataDir);
  const open = { takesMove };
  const bots = new Map<string, Record<string, any>>([["scout", { id: "scout", name: "Scout", threadId: "t-scout" }]]);
  const routines = [{ id: "brief", name: "Morning brief", botId: "scout", enabled: true }];
  const removed: string[] = [];
  const store = { bot: (id: string) => (bots.get(id) as unknown as BotRecord) ?? null, patchBot: (id: string, patch: object) => Object.assign(bots.get(id)!, patch) as unknown as BotRecord,
    get bots() { return [...bots.values()] as unknown as BotRecord[]; } };
  const moves = createBotMoves({
    store, routines: () => ({ listRoutines: () => routines as never, update: (id: string, patch: { enabled?: boolean }) => Object.assign(routines.find((routine) => routine.id === id)!, patch) as never,
      removeForBot: (botId: string) => { removed.push(botId); } }),
    webhooks: () => null, appEvents: () => null, waits: () => null, busy: () => false, selfKind, takesMove: () => open.takesMove,
  });
  const handler = createBotMoveRoutes({ moves, enabled: true, owner: (auth) => (auth as { owner?: boolean }).owner === true, dataDir, store });
  const ask = async (method: string, path: string, body?: unknown, auth = OWNER) => {
    const sent: Array<{ status: number; body: any }> = [];
    const out = await handler({
      req: { headers: {}, resume() {} } as unknown as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://localhost${path}`), path: path.split("?")[0], method, auth,
      json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    } as RouteContext);
    expect(out).not.toBe(PASS);
    return sent[0]!;
  };
  const post = (state: string, team: object, more: object = {}, auth = OWNER) => ask("POST", "/api/bot-moves/scout", { v: 1, state, team, ...more }, auth);
  return { ask, post, bots, routines, removed, open, dataDir, scout: () => bots.get("scout")! };
}
const live = (bot: Record<string, any>) => !bot.movedTo && bot.hidden !== true;

// The states a server without `botMove` knows: what it parses a move's request with.
const PLACE_BODIES = [
  { v: 1, state: "place-moving", team: GARAGE, lapse: true }, { v: 1, state: "place-returning", team: GARAGE }, { v: 1, state: "place-moved", team: GARAGE },
  { v: 1, state: "place-arrived", team: GARAGE, on: [] }, { v: 1, state: "repoint", team: GARAGE, from: MY_CLOUD.id },
];

describe("a move with a server of the person's own asks with states of its own", () => {
  it("the older states never take a server's id, on any kind of place: 400, nothing held, no routine removed", async () => {
    for (const kind of ["computer", "server", "cloud"] as const) {
      const fx = fixture(kind);
      for (const body of [{ state: "moving" }, { state: "moving", lapse: true }, { state: "returning" }, { state: "moved" }, { state: "arrived", on: [] }]) {
        const { state, ...more } = body;
        expect([kind, state, (await fx.post(state, GARAGE, more)).status]).toEqual([kind, state, 400]);
      }
      expect([live(fx.scout()), fx.routines[0]!.enabled, fx.removed]).toEqual([true, true, []]);
    }
  });

  it("a held bot asked to switch the older way stays held with its routines: the switch to a server is the place state only", async () => {
    const fx = fixture("computer");
    expect((await fx.post("place-moving", GARAGE)).body).toMatchObject({ movedTo: { team: GARAGE, state: "moving", held: ["routine:brief"] } });
    expect((await fx.post("moved", GARAGE)).status).toBe(400);
    expect(fx.scout().movedTo.state).toBe("moving");
    expect((await fx.post("place-moved", GARAGE)).body).toMatchObject({ movedTo: { team: GARAGE, state: "moved" } });
    expect([fx.removed, fx.routines.length, fx.routines[0]!.enabled], "kept here, off").toEqual([[], 1, false]);
  });

  it("the place states go only between places of the person's own: a team's id is 400", async () => {
    const fx = fixture("computer");
    for (const state of ["place-moving", "place-returning", "place-moved"]) expect((await fx.post(state, ACME)).status).toBe(400);
    expect((await fx.post("place-arrived", ACME, { on: [] })).status).toBe(400);
    expect((await fx.post("repoint", ACME, { from: GARAGE.id })).status).toBe(400);
    expect((await fx.post("repoint", GARAGE, { from: ACME.id })).status).toBe(400);
    expect((await fx.post("repoint", GARAGE)).status, "names the place the line names now").toBe(400);
    expect(fx.removed).toEqual([]);
  });

  it("a server takes only the place states; a computer and My Cloud keep the ones they had", async () => {
    const garage = fixture("server");
    for (const state of ["moving", "returning", "moved"]) expect((await garage.post(state, LAPTOP)).status).toBe(400);
    expect((await garage.post("arrived", LAPTOP, { on: [] })).status).toBe(400);
    expect(live(garage.scout())).toBe(true);
    expect((await garage.post("place-moving", LAPTOP, { lapse: true })).body).toMatchObject({ movedTo: { team: LAPTOP, state: "moving", lapseAt: expect.any(Number) } });
    expect((await garage.ask("GET", "/api/bot-moves/scout")).body).toMatchObject({ v: 1, holding: true });
    expect((await garage.ask("DELETE", `/api/bot-moves/scout?team=${LAPTOP.id}`)).status, "which of its holds").toBe(400);
    expect((await garage.ask("DELETE", `/api/bot-moves/scout?team=${LAPTOP.id}&state=returning`)).body).toEqual({ v: 1, released: true });
    expect((await garage.ask("DELETE", "/api/bot-moves/scout?team=my-cloud&state=moving")).body).toEqual({ v: 1, released: true });
    expect(live(garage.scout()), "another move's hold stays").toBe(false);
    expect((await garage.ask("DELETE", `/api/bot-moves/scout?team=${LAPTOP.id}&state=moving`)).body).toEqual({ v: 1, released: true });
    expect(live(garage.scout())).toBe(true);
    expect((await garage.post("place-moving", LAPTOP, { lapse: true })).status).toBe(200);
    expect((await garage.ask("DELETE", "/api/bot-moves/scout"), await garage.ask("DELETE", "/api/bot-moves/scout")).body, "an app from before the two names").toEqual({ v: 1, released: true });
    expect(live(garage.scout())).toBe(true);

    const cloud = fixture("cloud", { takesMove: false });
    expect((await cloud.post("moving", ACME, {}, ADMIN)).status).toBe(200);
    expect((await cloud.post("moved", ACME, {}, ADMIN)).status).toBe(200);
    expect(cloud.removed, "into a team, as before").toEqual(["scout"]);
    const laptop = fixture("computer", { takesMove: false });
    expect((await laptop.post("moving", MY_CLOUD, {}, ADMIN)).status, "to My Cloud, as before, whoever else has a link").toBe(200);
  });

  it("a bot arrives on a server held, is made live by place-arrived, and the computer's line of it comes back by `back`", async () => {
    const garage = fixture("server");
    garage.bots.set("rover", { id: "rover", name: "Rover", threadId: "t-rover", hidden: true, movedTo: arrivalMark(LAPTOP, 1) });
    const rover = (state: string, more: object = {}) => garage.ask("POST", "/api/bot-moves/rover", { v: 1, state, team: LAPTOP, ...more });
    expect((await rover("place-returning")).body).toMatchObject({ movedTo: { back: true, arrival: true } });
    expect((await rover("place-arrived", { on: [] })).body).toMatchObject({ arrived: { place: "server", from: LAPTOP } });
    expect(live(garage.bots.get("rover")!)).toBe(true);

    const laptop = fixture("computer");
    await laptop.post("place-moving", GARAGE);
    await laptop.post("place-moved", GARAGE);
    expect((await laptop.post("back", GARAGE)).body).toEqual({ v: 1, released: true });
    expect(live(laptop.scout())).toBe(true);
  });
});

describe("who may ask, and when", () => {
  it("no move begins while someone else can sign in, on a server and on this computer; it begins once they cannot", async () => {
    for (const kind of ["server", "computer"] as const) {
      const fx = fixture(kind, { takesMove: false });
      for (const state of ["place-moving", "place-returning"]) {
        expect([kind, state, await fx.post(state, kind === "server" ? LAPTOP : GARAGE)]).toEqual([kind, state, { status: 409, body: { error: NOT_ONE_OWNER, shared: true } }]);
      }
      expect(await fx.post("repoint", MY_CLOUD, { from: GARAGE.id })).toEqual({ status: 409, body: { error: NOT_ONE_OWNER, shared: true } });
      expect([live(fx.scout()), fx.routines[0]!.enabled]).toEqual([true, true]);
      fx.open.takesMove = true;
      expect((await fx.post("place-moving", kind === "server" ? LAPTOP : GARAGE)).status).toBe(200);
    }
  });

  it("a move that began finishes and stops whoever can sign in by then: the bot is never left live nowhere, nor held for good", async () => {
    const source = fixture("server");
    await source.post("place-moving", LAPTOP, { lapse: true });
    source.open.takesMove = false;
    expect((await source.post("place-moved", LAPTOP)).body, "the switch lands").toMatchObject({ movedTo: { state: "moved" } });

    const destination = fixture("computer");
    destination.bots.set("rover", { id: "rover", name: "Rover", threadId: "t-rover", hidden: true, movedTo: arrivalMark(GARAGE, 1) });
    destination.open.takesMove = false;
    expect((await destination.ask("POST", "/api/bot-moves/rover", { v: 1, state: "place-arrived", team: GARAGE, on: [] })).body, "the arrival lands").toMatchObject({ arrived: { place: "computer" } });
    expect(live(destination.bots.get("rover")!)).toBe(true);

    const stopped = fixture("computer");
    await stopped.post("place-moving", GARAGE);
    stopped.open.takesMove = false;
    expect((await stopped.ask("DELETE", "/api/bot-moves/scout")).status, "another computer lets go only of its own hold").toBe(200);
    expect(live(stopped.scout())).toBe(false);
    expect((await stopped.ask("DELETE", "/api/bot-moves/scout", undefined, APP)).body).toEqual({ v: 1, released: true });
    expect([live(stopped.scout()), stopped.routines[0]!.enabled]).toEqual([true, true]);
    expect((await stopped.ask("GET", "/api/bot-moves/scout")).status).toBe(200);
  });

  it("on a computer only a hold another computer asks for lapses, never one of its own app", async () => {
    const own = fixture("computer");
    expect((await own.post("place-moving", GARAGE, { lapse: true }, APP)).body.movedTo).not.toHaveProperty("lapseAt");
    const elsewhere = fixture("computer");
    expect((await elsewhere.post("place-moving", GARAGE, { lapse: true })).body.movedTo).toHaveProperty("lapseAt");
  });

  it("only the owner asks a place state or a size; on a server, only the owner asks anything", async () => {
    const laptop = fixture("computer");
    for (const body of PLACE_BODIES) expect((await laptop.ask("POST", "/api/bot-moves/scout", body, ADMIN)).status).toBe(403);
    expect((await laptop.ask("GET", "/api/bot-moves/scout/size", undefined, ADMIN)).status).toBe(403);
    expect((await laptop.ask("GET", "/api/bot-moves/scout", undefined, ADMIN)).status, "as before").toBe(200);
    expect(live(laptop.scout())).toBe(true);

    const garage = fixture("server");
    for (const [method, path, body] of [["GET", "/api/bot-moves/scout"], ["GET", "/api/bot-moves/scout/size"], ["DELETE", "/api/bot-moves/scout"],
      ["POST", "/api/bot-moves/scout", PLACE_BODIES[0]], ["POST", "/api/bot-moves/scout", { v: 1, state: "back", team: LAPTOP }]] as const) {
      expect([method, path, (await garage.ask(method, path, body, ADMIN)).status]).toEqual([method, path, 403]);
    }
    expect(live(garage.scout())).toBe(true);
  });

  it("repoint changes only a line that says where the bot lives", async () => {
    const fx = fixture("computer");
    expect(await fx.post("repoint", MY_CLOUD, { from: GARAGE.id }), "a live bot").toEqual({ status: 409, body: { error: "Scout is not a line that says where it lives." } });
    await fx.post("place-moving", GARAGE);
    expect((await fx.post("repoint", MY_CLOUD, { from: GARAGE.id })).status, "a hold").toBe(409);
    await fx.post("place-moved", GARAGE);
    expect((await fx.post("repoint", MY_CLOUD, { from: GARAGE.id })).body).toMatchObject({ v: 1, movedTo: { team: MY_CLOUD, state: "moved", held: ["routine:brief"] } });
    expect((await fx.post("repoint", LAPTOP, { from: GARAGE.id })).status, "a pointer that arrives late").toBe(409);
    expect([fx.scout().movedTo.team, fx.scout().hidden, fx.removed]).toEqual([MY_CLOUD, true, []]);
  });
});

describe("GET /api/bot-moves/:bot/size", () => {
  it("says how much a move of the bot would carry, and only that: no other method, no bot that is not here", async () => {
    const fx = fixture("server");
    mkdirSync(join(fx.dataDir, "workspaces", "scout"), { recursive: true });
    writeFileSync(join(fx.dataDir, "workspaces", "scout", "notes.md"), "12345");
    expect(await fx.ask("GET", "/api/bot-moves/scout/size")).toEqual({ status: 200, body: { v: 1, bytes: 5, files: 1, conversations: 0, rows: 0, cap: 200_000, overCap: false } });
    expect((await fx.ask("POST", "/api/bot-moves/scout/size", {})).status).toBe(405);
    expect((await fx.ask("GET", "/api/bot-moves/nobody/size")).status).toBe(404);
  });
});
