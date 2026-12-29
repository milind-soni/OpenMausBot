// One bot moved back to this computer from a server of the person's own, end to end and by the real engine: this
// computer's server and a real server (scripts/testing/own-home-fixture.ts), with main's own wiring for the move
// (electron/place-move-main.mjs) over the real list of the person's places (electron/own-places.mjs). Every request main
// sends either place is written down at the fetch it goes out through, so what reached this computer is read from the
// wire and not from the move's own rules. Disposable homes; no network; no Electron.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { installationOf } from "../electron/one-home-main.mjs";
import { createOwnPlaces, ownPlaceKey } from "../electron/own-places.mjs";
import { installPlaceMove } from "../electron/place-move-main.mjs";
import { launchOwnHomeFixture, type OwnHomeFixture, type OwnServer } from "../scripts/testing/own-home-fixture.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = OwnHomeFixture["local"];
type Bot = { id: string; threadId: string; name: string; title?: string; hidden?: boolean; mcpServers?: string[]; movedTo?: { state: string; team: { id: string; name: string }; back?: boolean } };
type View = { bot: { id: string }; to: { key: string; name: string }; from?: { key: string; name: string }; state: string; step: string; cancel: boolean; error?: string; code?: string;
  detail?: string; offHere?: { webhooks: string[]; tools: string[] } };
type Sent = { at: "computer" | "server"; method: string; path: string };

let fx: OwnHomeFixture;
let garage: OwnServer;
let garageKey = "", laptopEnv = "";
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
const routinesOf = async (side: Side, botId: string) => ((await side("GET", "/api/routines")).body.routines as Array<{ id: string; botId: string; enabled: boolean }>).filter((entry) => entry.botId === botId);
const hooksOf = async (side: Side, botId: string) => ((await side("GET", "/api/webhooks")).body.webhooks as Array<{ id: string; botId: string; enabled: boolean }>).filter((entry) => entry.botId === botId);

interface Main {
  moves: ReturnType<typeof installPlaceMove>;
  own: ReturnType<typeof createOwnPlaces>;
  page(channel: string, ...args: unknown[]): Promise<any>;
  beforeJournalWrite: ((value: any) => void) | null;
  close(): void;
}
let main: Main;
/** The server is no place this app can reach or name now. */
let gone = false;
const journal = () => { try { return (JSON.parse(readFileSync(join(fx.root, "place-moves.json"), "utf8")) as { moves: any[] }).moves; } catch { return []; } };

/** Main's wiring for the move, as the app that is open now runs it. `beforeJournalWrite`: a look at each write of the
 * moves' journal before it lands; throwing there is the app killed at that point. */
function wire(): Main {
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
  const localRequest = (route: string, init: RequestInit = {}) => {
    sent.push({ at: "computer", method: init.method ?? "GET", path: route });
    return fetch(`${fx.desktopBase}${route}`, { ...init, headers: { ...init.headers as Record<string, string>, "x-openmausbot-desktop-owner": fx.ownerCapability } });
  };
  const windowFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    if (String(url).startsWith(`${garage.base}/`)) sent.push({ at: "server", method: init.method ?? "GET", path: String(url).slice(garage.base.length) });
    return fx.windowFetch(url, init);
  }) as typeof fetch;
  const own = createOwnPlaces({
    environments: () => (gone ? [] : [garage.place]), fetch: windowFetch, local: localRequest, seen: file("places-seen.json"),
    rows: () => ({ bots: [], sections: [], newBot: false }), account: () => "person", switchedOn: () => true, focused: () => true, changed: () => {},
  });
  const moves = installPlaceMove({
    ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => { handlers.set(channel, handler); } }, cloudPage: () => "local",
    localRequest, fetch: windowFetch, ownPlaces: () => own, installation: async () => installationOf(laptopEnv),
    journal: file("place-moves.json"), sendState: (name: string) => file(name), log: (line: string) => { logs += `[main] ${line}\n`; }, lookMs: 50,
  } as never);
  return {
    moves, own,
    page: async (channel, ...args) => handlers.get(channel)!({}, ...args),
    get beforeJournalWrite() { return hooks.beforeJournalWrite; },
    set beforeJournalWrite(hook) { hooks.beforeJournalWrite = hook; },
    close() { moves.close(); own.close(); },
  };
}
async function placesKnown() {
  const listed = () => (main.own.places() ?? []).map((place: { key: string }) => place.key).join(",");
  for (let tries = 0; tries < 200 && listed() !== garageKey; tries++) { main.own.look(); await main.own.settled(); await sleep(100); }
  if (listed() !== garageKey) throw new Error(`places listed: ${listed()}`);
}
const view = (botId: string) => (main.moves.views() as View[]).find((entry) => entry.bot.id === botId) ?? null;
const settled = (botId: string, states: string[], timeout = 90_000) => expect.poll(() => view(botId)?.state ?? "gone", { timeout, interval: 100 }).toSatisfy((state: string) => states.includes(state));
async function where(botId: string) {
  const [here, there] = await Promise.all([botOn(fx.local, botId), botOn(garage.as, botId)]);
  return [live(here) ? "computer" : "", live(there) ? "server" : ""].filter(Boolean).join("+") || "none";
}
/** Where the bot is live, sampled the whole time `work` runs. */
async function watching<T>(botId: string, work: () => Promise<T>): Promise<{ seen: string[]; value: T }> {
  const seen = new Set<string>();
  let on = true;
  const loop = (async () => { while (on) { seen.add(await where(botId).catch(() => "?")); await sleep(25); } })();
  try { return { value: await work(), seen: [...seen] }; } finally { on = false; await loop; }
}
/** Moves the bot to the server with the forward engine, and waits for it to be done there. */
async function toGarage(bot: Bot) {
  await main.page("place-move:start", bot.id, garageKey);
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  await main.page("place-move:seen", bot.id);
  expect(await where(bot.id)).toBe("server");
}
/** A bot of this computer, with a chat, a file and a routine that is on, living on the server now. */
async function onGarage(name: string) {
  const bot = await make(fx.local, name);
  await turn(fx.local, bot, `Hello ${name}.`);
  mkdirSync(join(fx.desktopDataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(join(fx.desktopDataDir, "workspaces", bot.id, "notes.md"), `${name}'s notes.`);
  const made = (await fx.local("POST", "/api/routines", { name: `${name} daily`, prompt: "Report.", botId: bot.id, schedule: { type: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  await toGarage(bot);
  return { bot, routine: (made.routine ?? made).id as string };
}

beforeAll(async () => {
  fx = await launchOwnHomeFixture();
  garage = await fx.addServer("Garage server");
  garageKey = ownPlaceKey((await described(garage.base)).environmentId);
  laptopEnv = (await described(fx.desktopBase)).environmentId;
  main = wire();
  await placesKnown();
}, hostTimeout(180_000));
afterAll(async () => { main?.close(); await fx?.close(); });
afterEach((context) => { if (context.task.result?.state === "fail") console.log(logs.slice(-4000), fx.logs().slice(-4000)); });

const SECRET_ROUTES = /^\/api\/(?:logins|vault|cloud-connections\/|config|mcp|connectors|secrets|keys|composio|settings)/u;

it("there and back: a bot on the server moves to this computer with what it did there; webhooks and new command tools stay off; nothing of the person's comes", async () => {
  const { local } = fx;
  // A tool here that runs a command, which the bot did not use here before it left.
  expect((await local("POST", "/api/mcp/servers", { name: "dodo", command: "node", args: ["-e", "process.stdin.resume()"] })).status).toBe(201);
  expect((await local("PATCH", "/api/mcp/servers/dodo", { enabled: true })).status).toBe(200);
  const rover = await make(local, "Rover");
  expect((await local("PATCH", `/api/bots/${rover.id}`, { mcpServers: [] })).status).toBe(200);
  await turn(local, rover, "Plan the week.");
  await toGarage(rover);
  expect(await botOn(local, rover.id)).toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `place-${garageKey}` } } });

  // What it did on the server since: a turn, a new title, a routine and a webhook that are on, the command tool, a file;
  // and what is the person's there: a login and a saved secret.
  await turn(garage.as, rover, "Write the garage report.");
  expect((await garage.as("PATCH", `/api/bots/${rover.id}`, { title: "Field reporter", mcpServers: ["dodo"] })).status).toBe(200);
  const made = (await garage.as("POST", "/api/routines", { name: "Evening", prompt: "Report.", botId: rover.id, schedule: { type: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  const evening = (made.routine ?? made).id as string;
  const hooked = (await garage.as("POST", "/api/webhooks", { name: "Orders", prompt: "File it.", botId: rover.id })).body;
  const orders = (hooked.webhook ?? hooked).id as string;
  expect((await hooksOf(garage.as, rover.id)).find((hook) => hook.id === orders)?.enabled).toBe(true);
  mkdirSync(join(garage.dataDir, "workspaces", rover.id), { recursive: true });
  writeFileSync(join(garage.dataDir, "workspaces", rover.id, "garage.md"), "written on the server");
  expect((await garage.as("POST", "/api/logins", { site: "https://garage-shop.example.test", username: "person", password: "not-moved-back", bots: [rover.id] })).status).toBeLessThan(300);
  expect((await garage.as("POST", "/api/vault/secrets", { name: "Garage token", value: "sk-garage-not-moved", bots: [rover.id] })).status).toBeLessThan(300);

  const state = await main.page("place-move:state");
  expect(state.sources).toContainEqual({ key: garageKey, kind: "own-server", name: "Garage server", state: "ready" });
  expect(await main.page("place-move:facts", rover.id, "computer")).toMatchObject({ bot: { id: rover.id, name: "Rover" }, to: { key: "computer" }, from: { key: garageKey, name: "Garage server" }, webhooks: 1 });
  sent.length = 0;
  const { seen } = await watching(rover.id, async () => {
    expect(await main.page("place-move:start", rover.id, "computer")).toEqual({ started: true });
    await settled(rover.id, ["done", "failed", "refused"]);
  });
  expect(view(rover.id), logs.slice(-3000)).toMatchObject({ state: "done", to: { key: "computer" }, from: { key: garageKey, name: "Garage server" }, offHere: { webhooks: ["Orders"], tools: ["dodo"] } });
  expect(seen.filter((at) => at.includes("+")), "never live in two places").toEqual([]);
  expect(await where(rover.id)).toBe("computer");

  const here = await botOn(local, rover.id);
  expect(here).toMatchObject({ id: rover.id, threadId: rover.threadId, title: "Field reporter" });
  expect(here?.mcpServers ?? [], "a command tool it did not use here before stays off").not.toContain("dodo");
  expect((await rows(local, rover.threadId)).map((row) => row.text).join("\n")).toContain("Write the garage report.");
  expect(readFileSync(join(fx.desktopDataDir, "workspaces", rover.id, "garage.md"), "utf8")).toBe("written on the server");
  expect((await routinesOf(local, rover.id)).find((routine) => routine.id === evening)?.enabled, "routines run here now").toBe(true);
  expect((await hooksOf(local, rover.id)).find((hook) => hook.id === orders)?.enabled, "a webhook stays off until the person turns it on").toBe(false);
  // There: the line of where it lives, its routine kept and off, nothing deleted.
  expect(await botOn(garage.as, rover.id)).toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `computer-${installationOf(laptopEnv)}` } } });
  expect((await routinesOf(garage.as, rover.id)).find((routine) => routine.id === evening)?.enabled).toBe(false);
  expect(readFileSync(join(garage.dataDir, "workspaces", rover.id, "garage.md"), "utf8")).toBe("written on the server");
  expect((await garage.as("POST", `/api/bots/${rover.id}/messages`, { text: "Still there?", threadId: rover.threadId })).status).toBe(409);

  // Bot-only, from the wire: nothing written here that holds a login, secret, key or connected app, and nothing changed there.
  const writesHere = sent.filter((entry) => entry.at === "computer" && entry.method !== "GET");
  expect(writesHere.length).toBeGreaterThan(3);
  expect(writesHere.filter((entry) => SECRET_ROUTES.test(entry.path)), JSON.stringify(writesHere)).toEqual([]);
  expect(sent.filter((entry) => entry.at === "server" && entry.method !== "GET" && !entry.path.startsWith("/api/bot-moves/") && entry.path !== "/api/cloud-send/scope"), "only holds and the scope there").toEqual([]);
  expect(JSON.stringify((await local("GET", "/api/logins")).body)).not.toContain("garage-shop.example.test");
  expect(JSON.stringify((await local("GET", "/api/vault/secrets")).body)).not.toContain("Garage token");
  await main.page("place-move:seen", rover.id);

  // And out again: the forward move holds the line the server keeps, never a second copy there.
  await expect.poll(() => idle(local), { timeout: 60_000, interval: 100 }).toBe(true);
  await turn(local, rover, "Back home.");
  await toGarage(rover);
  expect((await rows(garage.as, rover.threadId)).map((row) => row.text).join("\n")).toContain("Back home.");
  expect(((await garage.as("GET", "/api/bots")).body.bots as Bot[]).filter((bot) => bot.id === rover.id)).toHaveLength(1);
}, hostTimeout(300_000));

const routineOn = async (side: Side, id: string) => ((await side("GET", "/api/routines")).body.routines as Array<{ id: string; enabled: boolean }>).find((entry) => entry.id === id)?.enabled;
/** Moves the bot back, and has the app killed as the move reaches `reached` (the write that would say so never lands). */
async function backKilledAt(bot: Bot, reached: (move: any) => boolean) {
  let killed = false;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (killed || reached(move)) { killed = true; throw new Error("killed"); }
  };
  const run = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, "computer");
    await expect.poll(() => killed, { timeout: 90_000, interval: 25 }).toBe(true);
    main.close();
  });
  expect(journal().find((move) => move.bot.id === bot.id), "the write the app died in never landed").not.toSatisfy(reached);
  return run.seen;
}

const KILL_POINTS = ["freeze", "final", "check", "switch", "switching", "teamDone", "done"] as const;
it.each(KILL_POINTS)("coming back, the app killed as the move reaches %s goes on from its journal, and the bot is never live in two places", async (point) => {
  const { bot, routine } = await onGarage(`Back-${point}`);
  await turn(garage.as, bot, `Done on the server, ${point}.`);
  const first = await backKilledAt(bot, (move) => (point === "switching" || point === "teamDone" ? move?.[point] === true : move?.phase === point));
  await fx.relaunch({ kill: true });
  main = wire();
  await placesKnown();
  const second = await watching(bot.id, async () => { await main.moves.kick(); await settled(bot.id, ["done", "failed", "refused"]); });
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  expect([...first, ...second.seen].filter((at) => at.includes("+")), "never live in two places").toEqual([]);
  expect(await where(bot.id)).toBe("computer");
  expect((await rows(fx.local, bot.threadId)).map((row) => row.text).join("\n")).toContain(`Done on the server, ${point}.`);
  expect(await routineOn(fx.local, routine), "on here").toBe(true);
  expect(await routineOn(garage.as, routine), "off there").toBe(false);
  expect(await botOn(garage.as, bot.id)).toMatchObject({ hidden: true, movedTo: { state: "moved" } });
  await main.page("place-move:seen", bot.id);
}, hostTimeout(240_000));

const CANCEL_POINTS = ["copy", "freeze", "final", "check", "switch"] as const;
it.each(CANCEL_POINTS)("coming back, cancelled at %s: the bot goes on working on the server as it was, and this computer keeps its line", async (point) => {
  const { bot, routine } = await onGarage(`Stay-${point}`);
  let asked = false, answered: boolean | null = null;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (asked || move?.phase !== point) return;
    asked = true;
    setImmediate(() => { void main.page("place-move:cancel", bot.id).then((said) => { answered = said.cancelled; }); });
  };
  const { seen } = await watching(bot.id, async () => {
    await main.page("place-move:start", bot.id, "computer");
    await expect.poll(() => view(bot.id) === null && answered !== null, { timeout: 90_000, interval: 25 }).toBe(true);
  });
  main.beforeJournalWrite = null;
  expect(answered).toBe(true);
  expect(seen.filter((at) => at.includes("+") || at === "computer"), "never live here, never in two places").toEqual([]);
  expect(await where(bot.id)).toBe("server");
  expect((await botOn(garage.as, bot.id))?.movedTo, "no hold there").toBeUndefined();
  expect(await routineOn(garage.as, routine), "its routine is on again there").toBe(true);
  expect(await botOn(fx.local, bot.id), "the line of where it lives").toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `place-${garageKey}` } } });
  expect((await garage.as("POST", `/api/bots/${bot.id}/messages`, { text: "Still there?", threadId: bot.threadId })).status, "it takes a turn there").toBe(202);
  await expect.poll(() => idle(garage.as), { timeout: 60_000, interval: 100 }).toBe(true);
}, hostTimeout(240_000));

it("the server let go of the bot before the switch (its hold lapsed): nothing switches, and the next try carries what it did meanwhile", async () => {
  const { bot } = await onGarage("Sleeper");
  // The app is killed with the check done, as a computer that sleeps past the server's hold.
  await backKilledAt(bot, (move) => move?.phase === "switch");
  expect((await garage.as("DELETE", `/api/bot-moves/${bot.id}`)).status).toBe(200);
  await turn(garage.as, bot, "Worked while the laptop slept.");
  main = wire();
  await placesKnown();
  const { seen } = await watching(bot.id, async () => {
    await main.moves.kick();
    await settled(bot.id, ["failed", "done", "refused"]);
    expect(view(bot.id), "the try that found the hold gone starts again from the copy").toMatchObject({ state: "failed" });
    expect(await where(bot.id)).toBe("server");
    await main.page("place-move:retry");
    await settled(bot.id, ["done", "refused"]);
  });
  expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
  expect(seen.filter((at) => at.includes("+")), "never live in two places").toEqual([]);
  expect(await where(bot.id)).toBe("computer");
  expect((await rows(fx.local, bot.threadId)).map((row) => row.text).join("\n")).toContain("Worked while the laptop slept.");
  await main.page("place-move:seen", bot.id);
}, hostTimeout(240_000));

it("once the server switched, the move finishes here even while the server can't be reached", async () => {
  const { bot } = await onGarage("Islander");
  // Killed right after the server's switch was written down, before this computer made the bot live.
  await backKilledAt(bot, (move) => move?.teamDone === true);
  const kept = JSON.parse(readFileSync(join(fx.root, "place-moves.json"), "utf8"));
  writeFileSync(join(fx.root, "place-moves.json"), JSON.stringify({ ...kept, moves: kept.moves.map((move: any) => (move.bot.id === bot.id ? { ...move, teamDone: true } : move)) }));
  expect(await where(bot.id), "between the two switch steps: live nowhere").toBe("none");
  gone = true;
  try {
    main = wire();
    await main.moves.kick();
    await settled(bot.id, ["done", "failed", "refused"], 30_000);
    expect(view(bot.id), logs.slice(-2000)).toMatchObject({ state: "done" });
    expect(await where(bot.id)).toBe("computer");
  } finally {
    main.close();
    gone = false;
    main = wire();
    await placesKnown();
  }
}, hostTimeout(120_000));

it("once someone else can sign in on the server, no bot comes back from it: refused before anything is held, and the bot goes on there", async () => {
  const { bot } = await onGarage("Guarded");
  const made = await garage.as("POST", "/api/share/link", { address: "https://garage.example.test", audience: "guest" });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const code = new URL(made.body.link).searchParams.get("code") ?? String(made.body.link).split("code=")[1];
  expect((await fetch(`${garage.base}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, label: "A friend's laptop" }) })).status).toBe(200);
  main.close();
  main = wire();
  await placesKnown();
  expect((await main.page("place-move:state")).sources).toContainEqual({ key: garageKey, kind: "own-server", name: "Garage server", state: "shared" });
  sent.length = 0;
  await expect(main.page("place-move:start", bot.id, "computer")).rejects.toThrow("Garage server has other people on it, so its bots don't move.");
  await main.moves.start({ bot: { id: bot.id, name: bot.name }, key: "computer", from: garageKey });
  await settled(bot.id, ["refused", "done", "failed"]);
  expect(view(bot.id)).toMatchObject({ state: "refused", code: "sharedThere" });
  expect(await where(bot.id)).toBe("server");
  expect((await botOn(garage.as, bot.id))?.movedTo, "never held there").toBeUndefined();
  expect(await botOn(fx.local, bot.id), "still the line of where it lives").toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `place-${garageKey}` } } });
  expect(sent.filter((entry) => entry.at === "server" && entry.method !== "GET" && !entry.path.startsWith("/api/bot-moves/")), "nothing written there").toEqual([]);
}, hostTimeout(120_000));
