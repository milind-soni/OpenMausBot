// A server of the person's own holding and taking one bot, as the servers themselves answer: this computer's server, a
// server that is the person's alone and one with other people on it (scripts/testing/own-home-fixture.ts), with the test
// standing in for the app's main process that will run the move. Disposable homes; no network.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchOwnHomeFixture, type OwnHomeFixture, type OwnServer } from "../scripts/testing/own-home-fixture.ts";
import { peerKey } from "./bot-link/protocol.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fx: OwnHomeFixture;
let garage: OwnServer, family: OwnServer, office: OwnServer;
let garageTeam: { id: string; name: string };
const LAPTOP = { id: "computer-inst-work-laptop", name: "Work laptop" };
const NOT_ONE_OWNER = "Other people can sign in here, so bots don't move to or from this place.";

beforeAll(async () => {
  fx = await launchOwnHomeFixture();
  garage = await fx.addServer("Garage server");
  family = await fx.addServer("Family server", { OMB_SIGNIN_MEMBER_EMAILS: "friend@example.test" });
  office = await fx.addServer("Office server", { OMB_SIGNIN_EMAILS: "one@example.test,two@example.test" });
  garageTeam = { id: `place-s${peerKey((await described(garage.base)).environmentId)}`, name: "Garage server" };
}, hostTimeout(120_000));
afterAll(async () => { await fx?.close(); });

type Side = OwnHomeFixture["local"];
type Bot = { id: string; name: string; hidden?: boolean; movedTo?: { state: string; team: { id: string }; back?: boolean; lapseAt?: number } };
const described = async (base: string) => (await (await fetch(`${base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string; capabilities: { botMove?: number; move?: number } };
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const make = async (side: Side, name: string) => (await side("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
const move = (side: Side, id: string, body: Record<string, unknown>) => side("POST", `/api/bot-moves/${id}`, { v: 1, ...body });
const arriving = (side: Side, id: string, from: { id: string; name: string }) => side("POST", "/api/bots", { id, name: "Rover", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, arriving: { team: from } });
const THERE = { git: "ok", ignoresCase: false, pathRoom: 3_900, freeBytes: null, tip: null, branch: null };
/** What each way to a bot's code answers: reading it here, and putting some in. */
const codeAnswers = async (ask: (method: string, path: string, body?: unknown) => Promise<{ status: number }>, id: string) => [...new Set(await Promise.all(([
  ["GET", "/there"], ["POST", "/look", { v: 1, ask: "a", there: THERE }], ["POST", "/pack", { v: 1, ask: "a", id: "m", there: THERE }], ["GET", "/part?id=m&offset=0&length=1"], ["POST", "/place", { v: 1, ask: "a", id: "m" }], ["DELETE", "?id=m"],
] as const).map(async ([method, what, body]) => (await ask(method, `/api/bot-moves/${id}/code${what}`, body)).status)))];
/** Asks `base` with a session's token. */
const session = (base: string, token: string) => async (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
/** Someone else signs in at `base` with a link its owner made for them. */
async function guestSignsIn(owner: Side, base: string) {
  const made = await owner("POST", "/api/share/link", { address: "https://garage.example.test", audience: "guest" });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const code = new URL(made.body.link).searchParams.get("code") ?? String(made.body.link).split("code=")[1];
  const paired = await fetch(`${base}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, label: "A friend's laptop" }) });
  expect(paired.status).toBe(200);
  return (await paired.json() as { token: string }).token;
}

it("a computer and a server that is one person's alone say they move one bot; a server with members, or with a second owner, does not, and answers an admin 403", async () => {
  expect((await described(fx.desktopBase)).capabilities.botMove).toBe(2);
  expect((await described(garage.base)).capabilities).toMatchObject({ botMove: 1, move: 1 });
  for (const shared of [family, office]) {
    expect((await described(shared.base)).capabilities.botMove, shared.name).toBeUndefined();
    const theirs = await make(shared.as, "Shared");
    expect((await shared.as("GET", `/api/bot-moves/${theirs.id}`)).status, shared.name).toBe(403);
    expect((await shared.as("GET", `/api/bot-moves/${theirs.id}/size`)).status, shared.name).toBe(403);
    for (const state of ["place-moving", "place-returning", "place-moved"]) expect((await move(shared.as, theirs.id, { state, team: LAPTOP })).status, `${shared.name} ${state}`).toBe(403);
    expect((await shared.as("DELETE", `/api/bot-moves/${theirs.id}`)).status, shared.name).toBe(403);
    expect(await codeAnswers(shared.as, theirs.id), shared.name).toEqual([403]);
    expect((await arriving(shared.as, "rover-0001", LAPTOP)).status, shared.name).toBe(403);
    expect(await botOn(shared.as, "rover-0001"), shared.name).toBeUndefined();
    expect(live(await botOn(shared.as, theirs.id)), shared.name).toBe(true);
  }
}, hostTimeout(60_000));

it("a bot's code is given to this computer's own app and a server's one owner, not to a phone paired with this computer", async () => {
  const mine = await make(fx.local, "Coder");
  const made = (await fx.local("POST", "/api/auth/pairing", { label: "Phone" })).body as { code: string };
  const paired = await (await fetch(`${fx.desktopBase}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: made.code, label: "Phone" }) })).json() as { token: string };
  const phone = session(fx.desktopBase, paired.token);
  expect((await phone("GET", `/api/bot-moves/${mine.id}/size`)).status, "it has full access").toBe(200);
  expect(await codeAnswers(phone, mine.id)).toEqual([403]);
  expect(await codeAnswers(session(fx.desktopBase, "x".repeat(43)), mine.id)).not.toContain(200);
  expect(await codeAnswers(fx.local, mine.id)).toContain(200);
  expect(await codeAnswers(garage.as, (await make(garage.as, "Coder")).id)).toContain(200);
}, hostTimeout(60_000));

it("the server holds its own bot for a move, lets it go when the move stops, and says how much the move would carry", async () => {
  const scout = await make(garage.as, "Scout");
  mkdirSync(join(garage.dataDir, "workspaces", scout.id), { recursive: true });
  writeFileSync(join(garage.dataDir, "workspaces", scout.id, "notes.md"), "12345");
  expect((await garage.as("GET", `/api/bot-moves/${scout.id}/size`)).body).toMatchObject({ v: 1, bytes: 5, files: 1, cap: 200_000, overCap: false });
  expect((await move(garage.as, scout.id, { state: "moving", team: LAPTOP })).status, "a server takes only the place states").toBe(400);
  expect((await move(garage.as, scout.id, { state: "place-moving", team: garageTeam })).body, "never to itself").toMatchObject({ error: "A bot does not move to the place it is in." });
  const held = await move(garage.as, scout.id, { state: "place-moving", team: LAPTOP, lapse: true });
  expect(held, JSON.stringify(held.body)).toMatchObject({ status: 200, body: { movedTo: { team: LAPTOP, state: "moving", lapseAt: expect.any(Number) } } });
  expect((await garage.as("POST", `/api/bots/${scout.id}/messages`, { text: "hello" })).status, "no turn while it is held").toBe(409);
  expect((await garage.as("GET", `/api/bot-moves/${scout.id}`)).body).toMatchObject({ holding: true });
  expect((await garage.as("DELETE", `/api/bot-moves/${scout.id}`)).body).toEqual({ v: 1, released: true });
  expect(live(await botOn(garage.as, scout.id))).toBe(true);
  // This computer answers the same states, from the app's own main process.
  const local = await make(fx.local, "Pip");
  expect((await move(fx.local, local.id, { state: "moving", team: garageTeam })).status, "the older state never takes a server's id").toBe(400);
  expect((await move(fx.local, local.id, { state: "place-moving", team: garageTeam, lapse: true })).body.movedTo, "a computer's hold never lapses").not.toHaveProperty("lapseAt");
  expect((await fx.local("DELETE", `/api/bot-moves/${local.id}`)).status).toBe(200);
}, hostTimeout(60_000));

it("a bot goes from this computer to the server and is live in one place at every step; its routine stays here, off", async () => {
  const rover = await make(fx.local, "Rover");
  const routine = (await fx.local("POST", "/api/routines", { name: "Evening", prompt: "Report.", botId: rover.id, schedule: { type: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  expect(routine?.routine?.id ?? routine?.id, JSON.stringify(routine)).toBeTruthy();
  const one = async (where: "computer" | "server" | "none") => expect([live(await botOn(fx.local, rover.id)), live(await botOn(garage.as, rover.id))]).toEqual([where === "computer", where === "server"]);
  const made = await arriving(garage.as, rover.id, LAPTOP);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect(await botOn(garage.as, rover.id), "made held: hidden, and no turn").toMatchObject({ hidden: true, movedTo: { state: "moving", back: true } });
  await one("computer");
  expect((await move(fx.local, rover.id, { state: "place-moving", team: garageTeam })).status).toBe(200);
  await one("none");
  expect((await move(garage.as, rover.id, { state: "place-arrived", team: LAPTOP, on: [] })).body).toMatchObject({ arrived: { place: "server", from: LAPTOP } });
  await one("server");
  expect((await move(fx.local, rover.id, { state: "place-moved", team: garageTeam })).body).toMatchObject({ movedTo: { state: "moved", team: garageTeam } });
  await one("server");
  const kept = ((await fx.local("GET", "/api/routines")).body.routines as Array<{ botId: string; enabled: boolean }>).filter((entry) => entry.botId === rover.id);
  expect(kept, "the line here keeps its routine, switched off").toEqual([expect.objectContaining({ enabled: false })]);
  expect((await fx.local("DELETE", `/api/bot-moves/${rover.id}`)).status, "past the switch it only goes forward").toBe(409);
  expect((await move(fx.local, rover.id, { state: "repoint", team: { id: "my-cloud", name: "My Cloud" }, from: garageTeam.id })).body).toMatchObject({ movedTo: { state: "moved", team: { id: "my-cloud" } } });
  await one("server");
}, hostTimeout(90_000));

it("once someone else can sign in, the server no longer says it moves bots and begins no move, but lets go of one it held", async () => {
  const scout = await make(garage.as, "Held");
  expect((await move(garage.as, scout.id, { state: "place-moving", team: LAPTOP, lapse: true })).status).toBe(200);
  const guest = session(garage.base, await guestSignsIn(garage.as, garage.base));
  expect(await codeAnswers(guest, scout.id)).toEqual([403]);
  expect((await described(garage.base)).capabilities.botMove).toBeUndefined();
  const other = await make(garage.as, "Other");
  expect(await move(garage.as, other.id, { state: "place-moving", team: LAPTOP })).toMatchObject({ status: 409, body: { error: NOT_ONE_OWNER, shared: true } });
  expect(await arriving(garage.as, "rover-0002", LAPTOP)).toMatchObject({ status: 409, body: { error: NOT_ONE_OWNER } });
  expect(await botOn(garage.as, "rover-0002")).toBeUndefined();
  expect(live(await botOn(garage.as, other.id))).toBe(true);
  expect((await garage.as("DELETE", `/api/bot-moves/${scout.id}`)).body).toEqual({ v: 1, released: true });
  expect(live(await botOn(garage.as, scout.id))).toBe(true);
}, hostTimeout(60_000));
