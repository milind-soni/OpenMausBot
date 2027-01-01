// One bot carried by this computer between two other places of the person's own, end to end and by the real engine: this
// computer's server, two servers of the person's own and a Cloud home with the Admin faked
// (scripts/testing/cloud-send-fixture.ts), with main's own wiring for the move (electron/place-move-main.mjs) over the real
// list of the person's places (electron/own-places.mjs). Every request main sends any place is written down at the fetch
// it goes out through, so what reached each place is read from the wire and not from the move's own rules. The servers'
// own clocks are moved on for a computer that sleeps. Disposable homes; no network; no Electron.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { openOwnerSession } from "../electron/cloud-send-main.mjs";
import { installationOf } from "../electron/one-home-main.mjs";
import { createOwnPlaces, ownPlaceKey } from "../electron/own-places.mjs";
import { installPlaceMove } from "../electron/place-move-main.mjs";
import { pairFile } from "../electron/place-move.mjs";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { OwnServer } from "../scripts/testing/own-home-fixture.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; threadId: string; name: string; title?: string; hidden?: boolean; movedTo?: { state: string; team: { id: string; name: string }; back?: boolean } };
type View = { bot: { id: string }; to: { key: string; name: string }; from?: { key: string; name: string }; state: string; step: string; cancel: boolean; error?: string; code?: string };
type Place = "computer" | "garage" | "studio" | "cloud";
type Sent = { at: Place; method: string; path: string };

let fx: CloudSendFixture;
let garage: OwnServer, studio: OwnServer;
let garageKey = "", studioKey = "", laptopEnv = "", garageEnv = "", studioEnv = "";
const sent: Sent[] = [];
let logs = "";
let clockFile = "";
/** Places this app can't reach now: every request to one fails as a network does. */
const down = new Set<Place>();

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
const routinesOf = async (side: Side, botId: string) => ((await side("GET", "/api/routines")).body.routines as Array<{ id: string; botId: string; enabled: boolean }>).filter((entry) => entry.botId === botId);
const hooksOf = async (side: Side, botId: string) => ((await side("GET", "/api/webhooks")).body.webhooks as Array<{ id: string; botId: string; enabled: boolean }>).filter((entry) => entry.botId === botId);
const sideOf = (place: Place): Side => (place === "computer" ? fx.local : place === "garage" ? garage.as : place === "studio" ? studio.as : fx.onCloud);
const PLACES: Place[] = ["computer", "garage", "studio", "cloud"];

interface Main {
  moves: ReturnType<typeof installPlaceMove>;
  own: ReturnType<typeof createOwnPlaces>;
  page(channel: string, ...args: unknown[]): Promise<any>;
  beforeJournalWrite: ((value: any) => void) | null;
  close(): void;
}
let main: Main;
/** Each one-time code the fake Admin gave main for My Cloud. */
let grants = 0;
/** Whether the Admin lets this person's bots move to My Cloud. */
let cloudTakes = true;
/** Whether main knows the account, and with it My Cloud. */
let cloudKnown = true;
/** How far main's own clock runs ahead. */
let skew = 0;

/** Main's wiring for the move, as the app that is open now runs it. `beforeJournalWrite`: a look at each write of the
 * moves' journal before it lands; throwing there is the app killed at that point. */
function wire(): Main {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const hooks: Pick<Main, "beforeJournalWrite"> = { beforeJournalWrite: null };
  const file = (name: string) => ({
    read: () => { try { return JSON.parse(readFileSync(join(fx.root, name), "utf8")); } catch { return null; } },
    write: (value: unknown) => {
      if (name === "relay-moves.json") hooks.beforeJournalWrite?.(value);
      writeFileSync(join(fx.root, `${name}.tmp`), JSON.stringify(value ?? null));
      renameSync(join(fx.root, `${name}.tmp`), join(fx.root, name));
    },
    remove: () => { rmSync(join(fx.root, name), { force: true }); },
  });
  const placeAt = (url: string): Place | null => (url.startsWith(`${garage.base}/`) ? "garage" : url.startsWith(`${studio.base}/`) ? "studio" : url.startsWith(`${fx.cloudBase}/`) ? "cloud"
    : url.startsWith(`${fx.desktopBase}/`) ? "computer" : null);
  const through = (base: (url: string, init: RequestInit) => Promise<Response>) => async (url: string | URL | Request, init: RequestInit = {}) => {
    const at = placeAt(String(url));
    if (at && down.has(at)) throw new TypeError("fetch failed");
    if (at) sent.push({ at, method: init.method ?? "GET", path: String(url).replace(/^http:\/\/127\.0\.0\.1:\d+/u, "") });
    return base(String(url), init);
  };
  const localRequest = (route: string, init: RequestInit = {}) => through((url, more) => fetch(url, { ...more, headers: { ...more.headers as Record<string, string>, "x-openmausbot-desktop-owner": fx.ownerCapability } }))(`${fx.desktopBase}${route}`, init);
  const servers = [garage, studio];
  const windowFetch = through((url, init) => {
    const server = servers.find((candidate) => url.startsWith(`${candidate.base}/`));
    const own = init.headers as Record<string, string> | undefined;
    return fetch(url, { ...init, headers: { ...own, ...(server && init.credentials !== "omit" && !own?.authorization ? { authorization: `Bearer ${server.token}` } : {}) } });
  }) as typeof fetch;
  // My Cloud through its edge, as the window reaches it; signed in with the Admin's one-time code only.
  const edgeFetch = through((url, init) => fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, ...fx.edge } })) as typeof fetch;
  // One owner session at My Cloud, held until no move needs it, as main's move session holds it.
  let held: ReturnType<typeof openOwnerSession> | null = null;
  const session = {
    open: () => (held ??= openOwnerSession({ origin: fx.cloudBase, grant: () => { grants++; return fx.grant("Move one bot"); } } as never, edgeFetch, { label: "Move one bot", background: false })
      .catch((error: unknown) => { held = null; throw error; })),
    end: async () => { const was = held; held = null; await (await was?.catch(() => null))?.close().catch(() => {}); },
  };
  const own = createOwnPlaces({
    environments: () => servers.map((server) => server.place), fetch: windowFetch, local: localRequest, seen: file("places-seen.json"),
    rows: () => ({ bots: [], sections: [], newBot: false }), account: () => "person", switchedOn: () => true, focused: () => true, changed: () => {},
  });
  const moves = installPlaceMove({
    ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => { handlers.set(channel, handler); } }, cloudPage: () => "local",
    localRequest, fetch: windowFetch, ownPlaces: () => own, installation: async () => installationOf(laptopEnv),
    cloud: () => (cloudKnown ? { origin: fx.cloudBase, open: () => session.open(), done: () => { void session.end(); } } : null), cloudTakes: () => cloudTakes,
    journal: file("relay-moves.json"), sendState: (name: string) => file(name), log: (line: string) => { logs += `[main] ${line}\n`; }, lookMs: 50, now: () => Date.now() + skew,
    // A place out of reach is looked for again after a quarter of a second, not of a minute.
    timers: { set: (work: () => void, ms: number) => setTimeout(work, Math.min(ms, 250)), clear: clearTimeout },
  } as never);
  return {
    moves, own,
    page: async (channel, ...args) => handlers.get(channel)!({}, ...args),
    get beforeJournalWrite() { return hooks.beforeJournalWrite; },
    set beforeJournalWrite(hook) { hooks.beforeJournalWrite = hook; },
    close() { moves.close(); own.close(); void session.end(); },
  };
}
async function placesKnown() {
  const want = [garageKey, studioKey].sort().join(",");
  const listed = () => (main.own.places() ?? []).map((place: { key: string }) => place.key).sort().join(",");
  for (let tries = 0; tries < 200 && listed() !== want; tries++) { main.own.look(); await main.own.settled(); await sleep(100); }
  if (listed() !== want) throw new Error(`places listed: ${listed()}`);
}
const view = (botId: string) => (main.moves.views() as View[]).find((entry) => entry.bot.id === botId) ?? null;
const settled = (botId: string, states: string[], timeout = 120_000) => expect.poll(() => view(botId)?.state ?? "gone", { timeout, interval: 100 }).toSatisfy((state: string) => states.includes(state));
async function where(botId: string) {
  const found = await Promise.all(PLACES.map(async (place) => (live(await botOn(sideOf(place), botId)) ? place : "")));
  return found.filter(Boolean).join("+") || "none";
}
/** Where the bot is live, sampled the whole time `work` runs. */
async function watching<T>(botId: string, work: () => Promise<T>): Promise<{ seen: string[]; value: T }> {
  const seen = new Set<string>();
  let on = true;
  const loop = (async () => { while (on) { seen.add(await where(botId).catch(() => "?")); await sleep(25); } })();
  try { return { value: await work(), seen: [...seen] }; } finally { on = false; await loop; }
}
const twice = (seen: string[]) => seen.filter((at) => at.includes("+"));
/** Moves the bot with the page's own channel, and waits for it to be done. */
async function moveTo(bot: Bot, key: string) {
  expect(await main.page("place-move:start", bot.id, key)).toEqual({ started: true });
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id), logs.slice(-3000)).toMatchObject({ state: "done" });
  await main.page("place-move:seen", bot.id);
}
/** A bot of this computer, with a chat, a file and a routine that is on, living on the garage server now. */
async function onGarage(name: string) {
  const bot = await make(fx.local, name);
  await turn(fx.local, bot, `Hello ${name}.`);
  mkdirSync(join(fx.desktopDataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(join(fx.desktopDataDir, "workspaces", bot.id, "notes.md"), `${name}'s notes.`);
  const made = (await fx.local("POST", "/api/routines", { name: `${name} daily`, prompt: "Report.", botId: bot.id, schedule: { type: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  await moveTo(bot, garageKey);
  expect(await where(bot.id)).toBe("garage");
  return { bot, routine: (made.routine ?? made).id as string };
}
const lineHere = async (botId: string) => (await botOn(fx.local, botId))?.movedTo;
const SECRET_ROUTES = /^\/api\/(?:logins|vault|cloud-connections\/|config|mcp|connectors|secrets|keys|composio|settings|onepassword|profile)/u;
const MOVE_ROUTES = /^\/(?:\.well-known\/openmausbot\/environment|api\/bot-moves\/[\w-]+(?:\/size)?|api\/cloud-send\/scope)$/u;

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-relay-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" } });
  clockFile = join(fx.root, "garage-clock-ahead");
  garage = await fx.addServer("Garage server", { clock: clockFile });
  studio = await fx.addServer("Studio");
  [garageEnv, studioEnv, laptopEnv] = await Promise.all([garage.base, studio.base, fx.desktopBase].map(async (base) => (await described(base)).environmentId));
  [garageKey, studioKey] = [ownPlaceKey(garageEnv), ownPlaceKey(studioEnv)];
  main = wire();
  await placesKnown();
}, hostTimeout(240_000));
afterAll(async () => { main?.close(); await fx?.close(); });
afterEach((context) => { down.clear(); cloudTakes = true; cloudKnown = true; if (context.task.result?.state === "fail") console.log(logs.slice(-4000), fx.logs().slice(-4000)); });

it("My Cloud, the servers and this computer each say they take part in a move of one bot, as nobody else can sign in to them", async () => {
  for (const base of [fx.cloudBase, garage.base, studio.base, fx.desktopBase]) expect((await described(base)).capabilities.botMove, base).toBe(base === fx.desktopBase ? 2 : 1);
}, hostTimeout(30_000));

it("server to server: the bot goes with what it did there, nothing of the person's goes, this computer keeps none of it and its line names where it lives; live in one place at every step", async () => {
  const { bot, routine } = await onGarage("Rover");
  // What it did on the garage server since, and what is the person's there: a login and a saved secret.
  await turn(garage.as, bot, "Write the garage report.");
  expect((await garage.as("PATCH", `/api/bots/${bot.id}`, { title: "Field reporter" })).status).toBe(200);
  const hooked = (await garage.as("POST", "/api/webhooks", { name: "Orders", prompt: "File it.", botId: bot.id })).body;
  const orders = (hooked.webhook ?? hooked).id as string;
  mkdirSync(join(garage.dataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(join(garage.dataDir, "workspaces", bot.id, "garage.md"), "written on the garage server");
  expect((await garage.as("POST", "/api/logins", { site: "https://garage-shop.example.test", username: "person", password: "never-carried", bots: [bot.id] })).status).toBeLessThan(300);
  expect((await garage.as("POST", "/api/vault/secrets", { name: "Garage token", value: "sk-garage-never-carried", bots: [bot.id] })).status).toBeLessThan(300);

  const facts = await main.page("place-move:facts", bot.id, studioKey);
  expect(facts).toMatchObject({ bot: { id: bot.id }, to: { key: studioKey, name: "Studio" }, from: { key: garageKey, name: "Garage server" }, webhooks: 1 });
  sent.length = 0;
  const { seen } = await watching(bot.id, () => moveTo(bot, studioKey));
  expect(twice(seen), "never live in two places").toEqual([]);
  expect(seen, "never live on this computer").not.toContain("computer");
  expect(await where(bot.id)).toBe("studio");

  const there = await botOn(studio.as, bot.id);
  expect(there).toMatchObject({ id: bot.id, threadId: bot.threadId, title: "Field reporter" });
  expect((await rows(studio.as, bot.threadId)).map((row) => row.text).join("\n")).toContain("Write the garage report.");
  expect(readFileSync(join(studio.dataDir, "workspaces", bot.id, "garage.md"), "utf8")).toBe("written on the garage server");
  expect((await routinesOf(studio.as, bot.id)).find((entry) => entry.id === routine)?.enabled, "routines run there now").toBe(true);
  expect((await hooksOf(studio.as, bot.id)).find((hook) => hook.id === orders)?.enabled, "a webhook stays off on a server until the person turns it on").toBe(false);
  expect(JSON.stringify((await studio.as("GET", "/api/logins")).body)).not.toContain("garage-shop.example.test");
  expect(JSON.stringify((await studio.as("GET", "/api/vault/secrets")).body)).not.toContain("Garage token");
  // Where it left: the hidden line of where it lives, its routine kept and off, nothing deleted.
  expect(await botOn(garage.as, bot.id)).toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `place-${studioKey}`, name: "Studio" } } });
  expect((await routinesOf(garage.as, bot.id)).find((entry) => entry.id === routine)?.enabled).toBe(false);
  expect(existsSync(join(garage.dataDir, "workspaces", bot.id, "garage.md"))).toBe(true);
  expect(await lineHere(bot.id), "this computer's line names where it lives now").toMatchObject({ state: "moved", team: { id: `place-${studioKey}`, name: "Studio" } });

  // From the wire: only the bot written there; only holds and the scope at the place it left; at this computer only its
  // own line; nothing at My Cloud.
  const writes = (at: Place) => sent.filter((entry) => entry.at === at && entry.method !== "GET");
  expect(writes("studio").length).toBeGreaterThan(3);
  expect(writes("studio").filter((entry) => SECRET_ROUTES.test(entry.path)), JSON.stringify(writes("studio"))).toEqual([]);
  expect(writes("garage").filter((entry) => !MOVE_ROUTES.test(entry.path)), "only holds and the scope there").toEqual([]);
  expect(writes("computer").map((entry) => `${entry.method} ${entry.path}`), "only this computer's own line").toEqual([`POST /api/bot-moves/${bot.id}`]);
  expect(sent.filter((entry) => entry.at === "cloud")).toEqual([]);
  // This computer carried it and kept none of it: no file of what it did there, and no record of the send.
  expect(existsSync(join(fx.desktopDataDir, "workspaces", bot.id, "garage.md"))).toBe(false);
  expect((await rows(fx.local, bot.threadId)).map((row) => row.text).join("\n")).not.toContain("Write the garage report.");
  expect(existsSync(join(fx.root, pairFile(garageEnv, studioEnv))), "the send's record is deleted once it is done").toBe(false);
}, hostTimeout(400_000));

it("server to My Cloud and on to the other server: My Cloud takes it with one code, the line the other server kept for it is pointed on, never a second bot", async () => {
  const { bot, routine } = await onGarage("Juno");
  await turn(garage.as, bot, "Notes from the garage.");
  grants = 0;
  sent.length = 0;
  const toCloud = await watching(bot.id, () => moveTo(bot, "cloud"));
  expect(twice(toCloud.seen)).toEqual([]);
  expect(await where(bot.id)).toBe("cloud");
  expect((await rows(fx.onCloud, bot.threadId)).map((row) => row.text).join("\n")).toContain("Notes from the garage.");
  expect((await routinesOf(fx.onCloud, bot.id)).find((entry) => entry.id === routine)?.enabled, "routines run on My Cloud now").toBe(true);
  expect(await botOn(garage.as, bot.id)).toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: "my-cloud" } } });
  expect(await lineHere(bot.id)).toMatchObject({ state: "moved", team: { id: "my-cloud" } });
  expect(grants, "one session at My Cloud for the whole move").toBeLessThanOrEqual(1);
  expect(sent.filter((entry) => entry.at === "cloud" && entry.method !== "GET" && SECRET_ROUTES.test(entry.path))).toEqual([]);
  await turn(fx.onCloud, bot, "Notes from My Cloud.");

  // On to the studio: My Cloud is the place it leaves, held with a lapsing hold, switching first.
  const toStudio = await watching(bot.id, () => moveTo(bot, studioKey));
  expect(twice(toStudio.seen)).toEqual([]);
  expect(await where(bot.id)).toBe("studio");
  expect((await rows(studio.as, bot.threadId)).map((row) => row.text).join("\n")).toContain("Notes from My Cloud.");
  expect(await botOn(fx.onCloud, bot.id)).toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `place-${studioKey}` } } });

  // And back to the garage, whose line still names My Cloud: pointed at the studio first, then brought up to date.
  expect(await botOn(garage.as, bot.id)).toMatchObject({ movedTo: { team: { id: "my-cloud" } } });
  const toGarage = await watching(bot.id, () => moveTo(bot, garageKey));
  expect(twice(toGarage.seen)).toEqual([]);
  expect(await where(bot.id)).toBe("garage");
  expect(((await garage.as("GET", "/api/bots")).body.bots as Bot[]).filter((entry) => entry.id === bot.id)).toHaveLength(1);
  expect(await lineHere(bot.id)).toMatchObject({ state: "moved", team: { id: `place-${garageKey}` } });
  // One for each move with My Cloud at one end, and one to check, before the garage's line is pointed on, that the bot is
  // not live on My Cloud, which that line named.
  expect(grants, "My Cloud's session is opened again only for a move that needs it").toBeLessThanOrEqual(3);
}, hostTimeout(600_000));

it("a move to My Cloud begins only while the Admin lets this person's bots move there; one under way finishes, and the way back stays open", async () => {
  const { bot } = await onGarage("Nia"), refused = "My Cloud can't move bots to or from your servers yet. Try again once it has updated itself, or once only you can sign in to it.";
  const listed = async () => ((await main.page("place-move:state")) as { sources: Array<{ key: string; state: string; onward?: false }> }).sources.find((place) => place.key === "cloud");
  cloudTakes = false;
  grants = 0;
  expect(await listed()).toMatchObject({ state: "ready", onward: false });
  expect(await main.page("place-move:facts", bot.id, "cloud")).toBeNull();
  await expect(main.page("place-move:start", bot.id, "cloud")).rejects.toThrow(refused);
  expect([view(bot.id), await where(bot.id), grants], "nothing began, and My Cloud was not asked").toEqual([null, "garage", 0]);

  cloudTakes = true;
  expect(await listed()).not.toHaveProperty("onward");
  main.beforeJournalWrite = (value) => { if ((value as { moves: Array<{ phase: string }> }).moves.some((move) => move.phase === "freeze")) cloudTakes = false; };
  await moveTo(bot, "cloud");
  main.beforeJournalWrite = null;
  expect([cloudTakes, await where(bot.id)], "under way, it went on").toEqual([false, "cloud"]);

  await moveTo(bot, studioKey);
  expect(await where(bot.id)).toBe("studio");
  await expect(main.page("place-move:start", bot.id, "cloud")).rejects.toThrow(refused);
  cloudTakes = true;
  await moveTo(bot, "cloud");
  cloudTakes = false;
  await moveTo(bot, "computer");
  expect(await where(bot.id)).toBe("computer");
}, hostTimeout(600_000));

it("Try again starts a move to My Cloud that stopped only once the Admin's word is known, and that it may begin", async () => {
  const { bot } = await onGarage("Tess");
  main.beforeJournalWrite = (value) => { for (const move of value.moves) if (move.bot.id === bot.id && move.phase === "copy") move.stopped = true; };
  await main.page("place-move:start", bot.id, "cloud");
  await settled(bot.id, ["refused"]);
  main.beforeJournalWrite = null;
  for (const known of [false, true]) {
    [cloudKnown, cloudTakes] = [known, false];
    for (const only of [bot.id, undefined]) await main.page("place-move:retry", only);
    await sleep(1_000);
    expect([view(bot.id)?.state, await where(bot.id)], known ? "not allowed" : "not known").toEqual(["refused", "garage"]);
  }
  cloudTakes = true;
  await main.page("place-move:retry", bot.id);
  await settled(bot.id, ["done"]);
  expect(await where(bot.id)).toBe("cloud");
  await main.page("place-move:seen", bot.id);
}, hostTimeout(600_000));

it("this computer sleeps half-way: the server's hold lapses, the bot goes on working there and is never stranded; on waking the move carries what it did meanwhile", async () => {
  const { bot } = await onGarage("Sleeper");
  writeFileSync(clockFile, "0");
  let asleep = false;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (asleep || move?.phase === "check") { asleep = true; throw new Error("asleep"); }
  };
  const first = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, studioKey);
    await expect.poll(() => asleep, { timeout: 120_000, interval: 25 }).toBe(true);
    main.close();
  });
  main.beforeJournalWrite = null;
  expect(await botOn(garage.as, bot.id), "held for the move, with a hold that lapses").toMatchObject({ movedTo: { state: "moving" } });
  expect((await botOn(studio.as, bot.id))?.movedTo, "the copy there is held, never live").toMatchObject({ back: true });

  // Thirty-one minutes pass for the garage server while this computer sleeps.
  writeFileSync(clockFile, String(31 * 60_000));
  await expect.poll(() => where(bot.id), { timeout: 60_000, interval: 250 }).toBe("garage");
  expect(await botOn(studio.as, bot.id), "the copy there stays hidden").toMatchObject({ hidden: true });
  await turn(garage.as, bot, "Worked while the laptop slept.");

  main = wire();
  await placesKnown();
  const second = await watching(bot.id, async () => {
    await main.moves.kick();
    await settled(bot.id, ["failed", "done", "refused"]);
    expect(view(bot.id), "the try that found the hold gone starts again from the copy").toMatchObject({ state: "failed" });
    expect(await where(bot.id)).toBe("garage");
    await main.page("place-move:retry");
    await settled(bot.id, ["done", "refused"]);
  });
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  expect(twice([...first.seen, ...second.seen]), "never live in two places").toEqual([]);
  expect(await where(bot.id)).toBe("studio");
  expect((await rows(studio.as, bot.threadId)).map((row) => row.text).join("\n")).toContain("Worked while the laptop slept.");
  await main.page("place-move:seen", bot.id);
}, hostTimeout(400_000));

it("this computer sleeps between the two switch steps: the bot is live nowhere until it wakes, then it finishes with only the place it goes to", async () => {
  const { bot } = await onGarage("Islander");
  let dropped = false;
  // The garage switched and that is written down; then nothing this computer sends reaches anyone.
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (!dropped && move?.teamDone === true) { dropped = true; down.add("studio"); down.add("garage"); }
  };
  const first = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, studioKey);
    await expect.poll(() => view(bot.id)?.state === "finishing" && Boolean(view(bot.id)?.error), { timeout: 120_000, interval: 50 }).toBe(true);
  });
  main.beforeJournalWrite = null;
  expect(view(bot.id)).toMatchObject({ state: "finishing", cancel: false, error: "Studio can't be reached. The move goes on when it's back." });
  expect(await where(bot.id), "between the two switch steps: live nowhere").toBe("none");
  main.close();
  // It wakes with the studio back and the garage still out of reach: only the studio is needed.
  down.delete("studio");
  main = wire();
  const second = await watching(bot.id, async () => { await main.page("place-move:retry"); await settled(bot.id, ["done", "failed", "refused"]); });
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  expect(twice([...first.seen, ...second.seen])).toEqual([]);
  down.clear();
  expect(await where(bot.id)).toBe("studio");
  await main.page("place-move:seen", bot.id);
  main.close();
  main = wire();
  await placesKnown();
}, hostTimeout(400_000));

it("cancelled before the switch: the bot goes on working where it was, the copy stays hidden, and this computer keeps nothing of it", async () => {
  const { bot, routine } = await onGarage("Stayer");
  let asked = false, answered: boolean | null = null;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (asked || move?.phase !== "final") return;
    asked = true;
    setImmediate(() => { void main.page("place-move:cancel", bot.id).then((said) => { answered = said.cancelled; }); });
  };
  const { seen } = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, studioKey);
    await expect.poll(() => view(bot.id) === null && answered !== null, { timeout: 120_000, interval: 25 }).toBe(true);
  });
  main.beforeJournalWrite = null;
  expect(answered).toBe(true);
  expect(twice(seen)).toEqual([]);
  expect(await where(bot.id)).toBe("garage");
  expect((await botOn(garage.as, bot.id))?.movedTo, "no hold there").toBeUndefined();
  expect((await routinesOf(garage.as, bot.id)).find((entry) => entry.id === routine)?.enabled, "its routine is on again there").toBe(true);
  expect(await botOn(studio.as, bot.id), "the copy is hidden, as the line of where it lives").toMatchObject({ hidden: true, movedTo: { state: "moved" } });
  expect(await lineHere(bot.id), "this computer's line is as it was").toMatchObject({ state: "moved", team: { id: `place-${garageKey}` } });
  expect(existsSync(join(fx.root, pairFile(garageEnv, studioEnv)))).toBe(false);
}, hostTimeout(400_000));

it("My Cloud out of reach after the server switched: the move waits without asking the Admin for code after code, and finishes once My Cloud is back", async () => {
  const { bot } = await onGarage("Courier");
  let dropped = false;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (!dropped && move?.teamDone === true) { dropped = true; down.add("cloud"); }
  };
  await main.page("place-move:start", bot.id, "cloud");
  await expect.poll(() => view(bot.id)?.state === "finishing" && Boolean(view(bot.id)?.error), { timeout: 120_000, interval: 50 }).toBe(true);
  main.beforeJournalWrite = null;
  expect(view(bot.id)).toMatchObject({ cancel: false, error: "My Cloud can't be reached. The move goes on when it's back." });
  // The app starts again while My Cloud is still down, and the move is tried again and again.
  main.close();
  main = wire();
  await placesKnown();
  grants = 0;
  for (let tries = 0; tries < 6; tries++) { await main.page("place-move:retry"); await main.moves.kick(); await sleep(250); }
  expect(grants, "at most one code while My Cloud does not answer").toBeLessThanOrEqual(1);
  expect(await where(bot.id), "between the two switch steps: live nowhere").toBe("none");
  down.delete("cloud");
  skew += 4 * 60_000;
  await main.page("place-move:retry");
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  expect(await where(bot.id)).toBe("cloud");
  expect(grants).toBeLessThanOrEqual(2);
  await main.page("place-move:seen", bot.id);
}, hostTimeout(400_000));

it("this computer's line went stale and names a place that keeps only a line for the bot: the move from there is refused, nothing is held or pointed, and the bot stays live where it is", async () => {
  const { bot } = await onGarage("Echo");
  await moveTo(bot, "cloud");
  await moveTo(bot, studioKey);
  await moveTo(bot, garageKey);
  expect(await where(bot.id)).toBe("garage");
  expect(await botOn(fx.onCloud, bot.id)).toMatchObject({ movedTo: { state: "moved", team: { id: `place-${studioKey}` } } });
  // This computer's line goes stale, as another computer's would, or one whose last re-point was refused: it names My Cloud.
  expect((await fx.local("POST", `/api/bot-moves/${bot.id}`, { v: 1, state: "repoint", team: { id: "my-cloud", name: "My Cloud" }, from: `place-${garageKey}` })).status).toBe(200);
  const studioLine = (await botOn(studio.as, bot.id))?.movedTo;
  sent.length = 0;
  const { seen } = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, studioKey).catch(() => {});
    await settled(bot.id, ["done", "failed", "refused"]);
  });
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "refused", code: "notThere", error: "Echo doesn't live on My Cloud any more: it lives on Studio. Nothing was moved." });
  expect(twice(seen), "never live in two places").toEqual([]);
  expect(await where(bot.id)).toBe("garage");
  expect((await botOn(studio.as, bot.id))?.movedTo, "the studio's line is as it was").toEqual(studioLine);
  expect(sent.filter((entry) => (entry.at === "studio" || entry.at === "cloud" || entry.at === "garage") && entry.method !== "GET" && entry.path.startsWith("/api/bot-moves/")), "nothing held or pointed anywhere").toEqual([]);
  expect(existsSync(join(fx.root, pairFile(await (async () => (await described(fx.cloudBase)).environmentId)(), studioEnv)))).toBe(false);
  await main.page("place-move:cancel", bot.id);
}, hostTimeout(600_000));
