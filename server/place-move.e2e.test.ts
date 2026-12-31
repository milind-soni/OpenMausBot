// One bot moved from this computer to a server of the person's own, end to end: this computer's server and real servers
// (scripts/testing/own-home-fixture.ts) with main's own wiring for the move (electron/place-move-main.mjs) over the real
// list of the person's places (electron/own-places.mjs). Every request main sends a server is written down here, at the
// fetch it goes out through, so what reached the destination is read from the wire and not from the move's own rules.
// Disposable homes; no network; no Electron: the test stands in for the page's channels and the window's sign-ins.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { installationOf } from "../electron/one-home-main.mjs";
import { createOwnPlaces, ownPlaceKey } from "../electron/own-places.mjs";
import { installPlaceMove } from "../electron/place-move-main.mjs";
import { pairFile } from "../electron/place-move.mjs";
import { launchOwnHomeFixture, type OwnHomeFixture, type OwnServer } from "../scripts/testing/own-home-fixture.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = OwnHomeFixture["local"];
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; movedTo?: { state: string; team: { id: string; name: string }; back?: boolean } };
type View = { bot: { id: string }; to: { key: string; name: string }; state: string; step: string; cancel: boolean; error?: string; code?: string; detail?: string };
type Sent = { server: string; method: string; path: string };

let fx: OwnHomeFixture;
let garage: OwnServer, family: OwnServer;
let garageKey = "", familyKey = "", laptop = { id: "", name: "Work laptop" }, laptopEnv = "";
const sent: Sent[] = [];
let logs = "";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const described = async (base: string) => (await (await fetch(`${base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string; capabilities: { botMove?: number } };
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const make = async (side: Side, name: string) => (await side("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
const idle = async (side: Side) => (await side("GET", "/api/bots")).body.bots.every((entry: { activity?: string; busy?: boolean }) => entry.activity !== "working" && !entry.busy);
const rows = async (side: Side, threadId: string) => ((await side("GET", `/api/threads/${threadId}/messages?limit=500`)).body?.messages ?? []) as Array<{ id: string; role: string; text?: string }>;
async function turn(side: Side, bot: Bot, text: string) {
  const before = (await rows(side, bot.threadId)).length;
  expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => await idle(side) && (await rows(side, bot.threadId)).length >= before + 2, { timeout: 60_000, interval: 100 }).toBe(true);
  expect(failedTurns((await rows(side, bot.threadId)).slice(before))).toEqual([]);
}

/** Main's wiring for the move, as the app that is open now runs it. `beforeJournalWrite`: a look at each write of the
 * moves' journal before it lands; throwing there is the app killed at that point. */
interface Main {
  moves: ReturnType<typeof installPlaceMove>;
  own: ReturnType<typeof createOwnPlaces>;
  page(channel: string, ...args: unknown[]): Promise<any>;
  beforeJournalWrite: ((value: any) => void) | null;
  close(): void;
}
let main: Main;
/** Saved places that are no real server (the old one below). */
const extraPlaces: Array<{ id: string; kind: "remote"; name: string; origin: string }> = [];
const journalFile = () => join(fx.root, "place-moves.json");
const journal = () => { try { return (JSON.parse(readFileSync(journalFile(), "utf8")) as { moves: any[] }).moves; } catch { return []; } };

function wire({ limits }: { limits?: { bytes: number; files: number } } = {}): Main {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const hooks: Pick<Main, "beforeJournalWrite"> = { beforeJournalWrite: null };
  const file = (name: string) => ({
    read: () => { try { return JSON.parse(readFileSync(join(fx.root, name), "utf8")); } catch { return null; } },
    write: (value: unknown) => {
      if (name === "place-moves.json") hooks.beforeJournalWrite?.(value);
      writeFileSync(join(fx.root, `${name}.tmp`), JSON.stringify(value ?? null));
      renameSync(join(fx.root, `${name}.tmp`), join(fx.root, name));
    },
  });
  const localRequest = (route: string, init: RequestInit = {}) => fetch(`${fx.desktopBase}${route}`, { ...init, headers: { ...init.headers as Record<string, string>, "x-openmausbot-desktop-owner": fx.ownerCapability } });
  const windowFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const server = [garage, family].find((candidate) => candidate && String(url).startsWith(`${candidate.base}/`));
    if (server) sent.push({ server: server.name, method: init.method ?? "GET", path: String(url).slice(server.base.length) });
    return fx.windowFetch(url, init);
  }) as typeof fetch;
  const own = createOwnPlaces({
    environments: () => [...[garage, family].filter(Boolean).map((server) => server.place), ...extraPlaces], fetch: windowFetch, local: localRequest, seen: file("places-seen.json"),
    rows: () => ({ bots: [], sections: [], newBot: false }), account: () => "person", switchedOn: () => true, focused: () => true, changed: () => {},
  });
  const moves = installPlaceMove({
    ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => { handlers.set(channel, handler); } }, cloudPage: () => "local",
    localRequest, fetch: windowFetch, ownPlaces: () => own, installation: async () => installationOf(laptopEnv),
    journal: file("place-moves.json"), sendState: (name: string) => file(name), log: (line: string) => { logs += `[main] ${line}\n`; },
    ...(limits ? { limits } : {}), lookMs: 50,
  } as never);
  return {
    moves, own,
    page: async (channel, ...args) => handlers.get(channel)!({}, ...args),
    get beforeJournalWrite() { return hooks.beforeJournalWrite; },
    set beforeJournalWrite(hook) { hooks.beforeJournalWrite = hook; },
    close() { moves.close(); own.close(); },
  };
}
/** The places are listed once each proved it is the person's own. */
async function placesKnown(expected: string[]) {
  const listed = () => (main.own.places() ?? []).map((place: { key: string }) => place.key).sort().join(",");
  for (let tries = 0; tries < 200 && listed() !== [...expected].sort().join(","); tries++) { main.own.look(); await main.own.settled(); await sleep(100); }
  if (listed() !== [...expected].sort().join(",")) throw new Error(`places listed: ${listed()}`);
}
const view = (botId: string) => (main.moves.views() as View[]).find((entry) => entry.bot.id === botId) ?? null;
const settled = (botId: string, states: string[], timeout = 90_000) => expect.poll(() => view(botId)?.state ?? "gone", { timeout, interval: 100 }).toSatisfy((state: string) => states.includes(state));
/** Never live in two places, asked of both servers at once. */
async function where(botId: string) {
  const [here, there] = await Promise.all([botOn(fx.local, botId), botOn(garage.as, botId)]);
  return [live(here) ? "computer" : "", live(there) ? "server" : ""].filter(Boolean).join("+") || "none";
}

beforeAll(async () => {
  fx = await launchOwnHomeFixture();
  garage = await fx.addServer("Garage server");
  family = await fx.addServer("Family server", { OMB_SIGNIN_MEMBER_EMAILS: "friend@example.test" });
  garageKey = ownPlaceKey((await described(garage.base)).environmentId);
  familyKey = ownPlaceKey((await described(family.base)).environmentId);
  laptopEnv = (await described(fx.desktopBase)).environmentId;
  laptop = { id: `computer-${installationOf(laptopEnv)}`, name: "Work laptop" };
  main = wire();
  await placesKnown([garageKey]);
}, hostTimeout(180_000));
afterAll(async () => { main?.close(); await fx?.close(); });
afterEach((context) => { if (context.task.result?.state === "fail") console.log(logs.slice(-4000), fx.logs().slice(-4000)); });

const SECRET_ROUTES = /^\/api\/(?:logins|vault|cloud-connections\/|config|mcp|connectors|secrets|keys|composio|settings)/u;
const writesTo = (server: string) => sent.filter((entry) => entry.server === server && entry.method !== "GET");

it("Move to Garage server: the bot, its chats, memory, files, skill and routine arrive; it is live there and a line here; nothing of the person's goes", async () => {
  const { local } = fx;
  const rover = await make(local, "Rover");
  expect((await local("PATCH", `/api/bots/${rover.id}`, { soul: "You are Rover." })).status).toBe(200);
  await turn(local, rover, "Plan the week.");
  expect((await local("PUT", `/api/bots/${rover.id}/memory/file`, { path: "MEMORY.md", text: "# Memory\n\n- Walks at nine.\n" })).status).toBeLessThan(300);
  mkdirSync(join(fx.desktopDataDir, "workspaces", rover.id, "notes"), { recursive: true });
  writeFileSync(join(fx.desktopDataDir, "workspaces", rover.id, "notes", "plan.md"), "the plan");
  const made = (await local("POST", "/api/routines", { name: "Evening", prompt: "Report.", botId: rover.id, schedule: { type: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  const routine = (made.routine ?? made).id as string;
  // What is the person's, and must stay: a login, a saved secret and a tool with a key.
  const login = await local("POST", "/api/logins", { site: "https://shop.example.test", username: "person", password: "hunter2-not-moved", bots: [rover.id] });
  expect(login.status, JSON.stringify(login.body)).toBeLessThan(300);
  const secret = await local("POST", "/api/vault/secrets", { name: "Shop token", value: "sk-not-moved-123456", bots: [rover.id] });
  expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
  // And what a move of everything carries as apps and keys: a tool with a key, and an AI key.
  expect((await local("POST", "/api/mcp/servers", { name: "dodo", command: "node", args: ["-e", "process.stdin.resume()"], env: { DODO_PAYMENTS_API_KEY: "dodo-key-not-moved" } })).status).toBe(201);
  expect((await local("PATCH", "/api/mcp/servers/dodo", { enabled: true })).status).toBe(200);
  const listed = (await local("GET", "/api/cloud-connections")).body.connections as Array<{ id: string }>;
  expect(listed.map((entry) => entry.id), "this computer has connections a whole move would send").toContain("mcp:dodo");

  const state = await main.page("place-move:state");
  expect(state).toMatchObject({ on: true, places: [{ key: garageKey, name: "Garage server", state: "ready" }] });
  expect(await main.page("place-move:facts", rover.id, garageKey)).toMatchObject({ bot: { id: rover.id, name: "Rover" }, to: { key: garageKey, name: "Garage server" }, folder: null });
  sent.length = 0;
  expect(await main.page("place-move:start", rover.id, garageKey)).toEqual({ started: true });
  const seen = new Set<string>();
  const watch = setInterval(() => { void where(rover.id).then((at) => seen.add(at)); }, 40);
  await settled(rover.id, ["done", "failed", "refused"]);
  clearInterval(watch);
  expect(view(rover.id), logs).toMatchObject({ state: "done", to: { key: garageKey, name: "Garage server" } });
  expect([...seen].filter((at) => at.includes("+")), "never live in two places").toEqual([]);
  expect(await where(rover.id)).toBe("server");

  const there = await botOn(garage.as, rover.id);
  expect(there).toMatchObject({ id: rover.id, threadId: rover.threadId, name: "Rover" });
  expect((await rows(garage.as, rover.threadId)).map((row) => row.text).join("\n")).toContain("Plan the week.");
  expect((await garage.as("GET", `/api/bots/${rover.id}/memory/file?path=MEMORY.md`)).body.text).toContain("Walks at nine.");
  expect(readFileSync(join(garage.dataDir, "workspaces", rover.id, "notes", "plan.md"), "utf8")).toBe("the plan");
  const routinesThere = ((await garage.as("GET", "/api/routines")).body.routines as Array<{ id: string; botId: string; enabled: boolean }>).filter((entry) => entry.botId === rover.id);
  expect(routinesThere, "the routine that was on here is on there").toEqual([expect.objectContaining({ id: routine, enabled: true })]);

  // Here: hidden, the line of where it lives, its routine kept and off; nothing deleted.
  expect(await botOn(local, rover.id)).toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `place-${garageKey}`, name: "Garage server" } } });
  const routinesHere = ((await local("GET", "/api/routines")).body.routines as Array<{ id: string; botId: string; enabled: boolean }>).filter((entry) => entry.botId === rover.id);
  expect(routinesHere).toEqual([expect.objectContaining({ id: routine, enabled: false })]);
  expect(readFileSync(join(fx.desktopDataDir, "workspaces", rover.id, "notes", "plan.md"), "utf8")).toBe("the plan");
  expect((await rows(local, rover.threadId)).length).toBeGreaterThan(1);

  // Bot-only, from the wire: no write to anything that holds a login, secret, key or connected app.
  const writes = writesTo("Garage server");
  expect(writes.length).toBeGreaterThan(3);
  expect(writes.filter((entry) => SECRET_ROUTES.test(entry.path)), JSON.stringify(writes)).toEqual([]);
  expect(JSON.stringify((await garage.as("GET", "/api/logins")).body)).not.toContain("shop.example.test");
  expect(JSON.stringify((await garage.as("GET", "/api/vault/secrets")).body)).not.toContain("Shop token");
  expect(JSON.stringify((await garage.as("GET", "/api/mcp/servers")).body)).not.toContain("dodo");
  expect(((await garage.as("GET", "/api/cloud-connections")).body.connections as Array<{ id: string }>).map((entry) => entry.id)).not.toContain("mcp:dodo");
  expect(readFileSync(join(fx.root, pairFile(laptopEnv, (await described(garage.base)).environmentId)), "utf8"), "the send's state is the pair's").toContain("place-move");
  expect(laptop.id).toMatch(/^computer-/u);
}, hostTimeout(180_000));

/** A bot with something of each kind a move carries, and a routine that is on. */
async function seeded(name: string) {
  const bot = await make(fx.local, name);
  await turn(fx.local, bot, `Hello ${name}.`);
  mkdirSync(join(fx.desktopDataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(join(fx.desktopDataDir, "workspaces", bot.id, "notes.md"), `${name}'s notes, forty bytes or more of them.`);
  const made = (await fx.local("POST", "/api/routines", { name: `${name} daily`, prompt: "Report.", botId: bot.id, schedule: { type: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  return { bot, routine: (made.routine ?? made).id as string };
}
const routineOn = async (side: Side, id: string) => ((await side("GET", "/api/routines")).body.routines as Array<{ id: string; enabled: boolean }>).find((entry) => entry.id === id)?.enabled;
/** Where the bot is live, sampled the whole time `work` runs. */
async function watching<T>(botId: string, work: () => Promise<T>): Promise<{ seen: string[]; value: T }> {
  const seen = new Set<string>();
  let on = true;
  const loop = (async () => { while (on) { seen.add(await where(botId).catch(() => "?")); await sleep(25); } })();
  try { return { value: await work(), seen: [...seen] }; } finally { on = false; await loop; }
}

const KILL_POINTS = ["freeze", "final", "check", "switch", "switching", "teamDone", "done"] as const;
it.each(KILL_POINTS)("the app killed as the move reaches %s goes on from its journal after a restart, and the bot is never live in two places", async (point) => {
  const { bot, routine } = await seeded(`Kill-${point}`);
  const reached = (move: any) => (point === "switching" || point === "teamDone" ? move?.[point] === true : move?.phase === point);
  let killed = false;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (killed || reached(move)) { killed = true; throw new Error("killed"); }
  };
  const first = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, garageKey);
    await expect.poll(() => killed, { timeout: 90_000, interval: 25 }).toBe(true);
    main.close();
  });
  expect(journal().find((move) => move.bot.id === bot.id), "the write the app died in never landed").not.toSatisfy(reached);
  await fx.relaunch({ kill: true });
  main = wire();
  await placesKnown([garageKey]);
  const second = await watching(bot.id, async () => { await main.moves.kick(); await settled(bot.id, ["done", "failed", "refused"]); });
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  expect([...first.seen, ...second.seen].filter((at) => at.includes("+")), "never live in two places").toEqual([]);
  expect(await where(bot.id)).toBe("server");
  expect(readFileSync(join(garage.dataDir, "workspaces", bot.id, "notes.md"), "utf8")).toContain("notes");
  expect((await rows(garage.as, bot.threadId)).map((row) => row.text).join("\n")).toContain(`Hello Kill-${point}.`);
  expect(await routineOn(garage.as, routine), "on there").toBe(true);
  expect(await routineOn(fx.local, routine), "off here").toBe(false);
  expect(await botOn(fx.local, bot.id)).toMatchObject({ hidden: true, movedTo: { state: "moved" } });
}, hostTimeout(240_000));

const CANCEL_POINTS = ["copy", "freeze", "final", "check", "switch"] as const;
it.each(CANCEL_POINTS)("cancelled at %s: both holds are let go of, the bot is live here as it was, and nothing is live there", async (point) => {
  const { bot, routine } = await seeded(`Cancel-${point}`);
  let asked = false, answered: boolean | null = null;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (asked || move?.phase !== point) return;
    asked = true;
    // Once this write has landed: the person's decision, as the page's Cancel sends it.
    setImmediate(() => { void main.page("place-move:cancel", bot.id).then((said) => { answered = said.cancelled; }); });
  };
  const { seen } = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, garageKey);
    await expect.poll(() => view(bot.id) === null && answered !== null, { timeout: 90_000, interval: 25 }).toBe(true);
  });
  main.beforeJournalWrite = null;
  expect(answered).toBe(true);
  expect(journal().find((move) => move.bot.id === bot.id), "the move is over").toBeUndefined();
  expect(seen.filter((at) => at.includes("+") || at === "server"), "never live there, never in two places").toEqual([]);
  expect(await where(bot.id)).toBe("computer");
  const here = await botOn(fx.local, bot.id);
  expect(here?.movedTo, "no hold here").toBeUndefined();
  expect(await routineOn(fx.local, routine), "its routine is on again here").toBe(true);
  const there = await botOn(garage.as, bot.id);
  if (there) expect(there, "its copy there stays hidden, a line and never held").toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: laptop.id } } });
  expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text: "Still here?", threadId: bot.threadId })).status, "it takes a turn here").toBe(202);
  await expect.poll(() => idle(fx.local), { timeout: 60_000, interval: 100 }).toBe(true);
  if (point !== "check") return;
  // And it moves when asked again: the copy left there is held again, never made twice.
  await main.page("place-move:start", bot.id, garageKey);
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  expect(await where(bot.id)).toBe("server");
  expect((await rows(garage.as, bot.threadId)).map((row) => row.text).join("\n")).toContain("Still here?");
}, hostTimeout(240_000));

it("at the switch there is no cancel: the move finishes", async () => {
  const { bot } = await seeded("Finisher");
  let answered: boolean | null = null;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (answered === null && move?.switching === true) setImmediate(() => { answered = main.moves.cancel(bot.id); });
  };
  await main.page("place-move:start", bot.id, garageKey);
  await settled(bot.id, ["done", "failed", "refused"]);
  main.beforeJournalWrite = null;
  expect(answered).toBe(false);
  expect(view(bot.id)).toMatchObject({ state: "done", cancel: false });
  expect(await where(bot.id)).toBe("server");
}, hostTimeout(120_000));

it("the default MausBot and a Chief of Staff do not move alone", async () => {
  const bots = (await fx.local("GET", "/api/bots")).body.bots as Array<Bot & { defaultBot?: boolean }>;
  const helper = bots.find((bot) => bot.defaultBot)!;
  expect(helper, "this computer has its default bot").toBeTruthy();
  const chief = await make(fx.local, "Chief");
  expect((await fx.local("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true })).status).toBe(200);
  sent.length = 0;
  await expect(main.page("place-move:start", helper.id, garageKey)).rejects.toThrow(/stays on this computer/u);
  await expect(main.page("place-move:start", chief.id, garageKey)).rejects.toThrow(/Chief of Staff/u);
  // Past the page's own check, the move itself refuses them, before anything is held or copied.
  for (const bot of [helper, chief]) {
    await main.moves.start({ bot: { id: bot.id, name: bot.name }, key: garageKey });
    await settled(bot.id, ["refused", "done", "failed"]);
    expect(view(bot.id)).toMatchObject({ state: "refused", code: bot === helper ? "default" : "chief" });
    expect(main.moves.cancel(bot.id)).toBe(true);
    await expect.poll(() => view(bot.id), { timeout: 20_000, interval: 50 }).toBeNull();
    expect(live(await botOn(fx.local, bot.id)) || Boolean(helper === bot)).toBe(true);
  }
  expect(writesTo("Garage server"), "nothing was written there").toEqual([]);
}, hostTimeout(60_000));

it("a bot over the limit is refused before anything is written anywhere", async () => {
  const { bot } = await seeded("Heavy");
  writeFileSync(join(fx.desktopDataDir, "workspaces", bot.id, "big.bin"), Buffer.alloc(4096, 7));
  main.close();
  for (const [limits, code, words] of [[{ bytes: 2048, files: 50_000 }, "tooBig", /A move carries up to/u], [{ bytes: 5 * 1024 ** 3, files: 1 }, "tooManyFiles", /2 files/u]] as const) {
    main = wire({ limits });
    await placesKnown([garageKey]);
    sent.length = 0;
    await main.page("place-move:start", bot.id, garageKey);
    await settled(bot.id, ["refused", "done", "failed"]);
    expect(view(bot.id), logs.slice(-1000)).toMatchObject({ state: "refused", code, error: expect.stringMatching(words) });
    expect(writesTo("Garage server"), "nothing was written there").toEqual([]);
    expect(await botOn(garage.as, bot.id), "no copy was made").toBeUndefined();
    expect(live(await botOn(fx.local, bot.id)), "still here, never held").toBe(true);
    expect(main.moves.cancel(bot.id)).toBe(true);
    await expect.poll(() => view(bot.id), { timeout: 20_000, interval: 50 }).toBeNull();
    main.close();
  }
  main = wire();
  await placesKnown([garageKey]);
}, hostTimeout(120_000));

it("a server with members is never a place to move to", async () => {
  const { bot } = await seeded("Stayer");
  expect(((await main.page("place-move:state")).places as Array<{ key: string }>).map((place) => place.key)).not.toContain(familyKey);
  sent.length = 0;
  await expect(main.page("place-move:start", bot.id, familyKey)).rejects.toThrow();
  expect(writesTo("Family server")).toEqual([]);
  expect(live(await botOn(fx.local, bot.id))).toBe(true);
}, hostTimeout(60_000));

let old: Server | null = null;
afterAll(() => { old?.close(); });
it("a server on a release from before it moved one bot: no move, and the page is told to update it", async () => {
  // Faked: no older server can be started here. It answers as a server of the person's own that takes a whole move
  // and knows none of the words of a move of one bot.
  const environmentId = "0f0e0d0c-0b0a-4908-8706-050403020100";
  old = createServer((req, res) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/api/auth/session") return send(200, { kind: "session", own: true, environmentId });
    if (req.url === "/.well-known/openmausbot/environment") return send(200, { environmentId, label: "Old server", capabilities: { move: 1 } });
    if (req.url?.startsWith("/api/bots")) return send(200, { bots: [] });
    return send(404, { error: "Bots move into a team from My Cloud." });
  });
  await new Promise<void>((resolve) => old!.listen(0, "127.0.0.1", resolve));
  const port = (old.address() as { port: number }).port;
  main.close();
  extraPlaces.push({ id: "place-old", kind: "remote", name: "Old server", origin: `http://127.0.0.1:${port}` });
  main = wire();
  const oldKey = ownPlaceKey(environmentId);
  await placesKnown([garageKey, oldKey]);
  const { bot } = await seeded("Waiter");
  expect((await main.page("place-move:state")).places).toContainEqual({ key: oldKey, kind: "own-server", name: "Old server", state: "update" });
  await expect(main.page("place-move:start", bot.id, oldKey)).rejects.toThrow("Update Old server to move bots here.");
  await main.moves.start({ bot: { id: bot.id, name: bot.name }, key: oldKey });
  await settled(bot.id, ["refused", "done", "failed"]);
  expect(view(bot.id)).toMatchObject({ state: "refused", code: "update", error: "Update Old server to move bots here." });
  expect(live(await botOn(fx.local, bot.id)), "still here, never held").toBe(true);
  main.moves.cancel(bot.id);
  await expect.poll(() => view(bot.id), { timeout: 20_000, interval: 50 }).toBeNull();
  main.close();
  extraPlaces.length = 0;
  main = wire();
  await placesKnown([garageKey]);
}, hostTimeout(60_000));

it("once someone else can sign in at the destination, it takes no move", async () => {
  const { bot } = await seeded("Late");
  const made = await garage.as("POST", "/api/share/link", { address: "https://garage.example.test", audience: "guest" });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const code = new URL(made.body.link).searchParams.get("code") ?? String(made.body.link).split("code=")[1];
  expect((await fetch(`${garage.base}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, label: "A friend's laptop" }) })).status).toBe(200);
  expect((await described(garage.base)).capabilities.botMove).toBeUndefined();
  main.close();
  main = wire();
  await placesKnown([garageKey]);
  expect((await main.page("place-move:state")).places).toContainEqual({ key: garageKey, kind: "own-server", name: "Garage server", state: "shared" });
  sent.length = 0;
  await expect(main.page("place-move:start", bot.id, garageKey)).rejects.toThrow("Garage server has other people on it, so bots don't move there.");
  await main.moves.start({ bot: { id: bot.id, name: bot.name }, key: garageKey });
  await settled(bot.id, ["refused", "done", "failed"]);
  expect(view(bot.id)).toMatchObject({ state: "refused", code: "shared" });
  expect(writesTo("Garage server").filter((entry) => !entry.path.startsWith("/api/bot-moves/")), "nothing but the question it refused").toEqual([]);
  expect(await botOn(garage.as, bot.id), "no copy was made").toBeUndefined();
  expect(live(await botOn(fx.local, bot.id)), "still here, never held").toBe(true);
}, hostTimeout(90_000));
