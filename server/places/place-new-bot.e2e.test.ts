// A new bot made on a server of the person's own from this computer's page, end to end on real servers
// (scripts/testing/own-home-fixture.ts): this computer's server and a second server with the fake engine. Main's own
// wiring sits between them as the app has it: own-places.mjs lists the server, places-together.mjs readies its session
// (place-chat-main.mjs) for the new bot, the page asks this computer's server to make it, and it then opens in place.
// Disposable homes; no network.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPlaceChatMain } from "../../electron/place-chat-main.mjs";
import { createPlacesTogether, type PlacesTogether } from "../../electron/places-together.mjs";
import { launchOwnHomeFixture, type OwnHomeFixture, type OwnServer } from "../../scripts/testing/own-home-fixture.ts";
import { ownId } from "../../shared/place-ids.ts";
import { hostTimeout } from "../testing/host-timeout.ts";

type Told = { type: string; place: string; origin?: string; token: string | null };
type WireBot = { id: string; threadId: string; name: string; title?: string; modelSelection?: { instanceId: string; model: string } };
const PLACES_EVERY_MS = 60_000;
const codeOf = async (response: Response) => ((await response.json()) as { code?: string }).code;

let fx: OwnHomeFixture, mini: OwnServer, together: PlacesTogether, chat: ReturnType<typeof createPlaceChatMain>, key: string;
const told: Told[] = [];
let clock = Date.now();

const page = (path: string, init: RequestInit = {}) => fetch(`${fx.desktopBase}${path}`, { ...init, headers: { "x-openmausbot-desktop-owner": fx.ownerCapability, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
const settle = async () => { for (let turn = 0; turn < 6; turn += 1) { await together.ownPlaces()?.settled(); await new Promise((resolve) => setTimeout(resolve, 20)); } };
const look = async () => { clock += PLACES_EVERY_MS; together.state("computer"); await settle(); return together.state("computer"); };
const tokenOf = (place: string) => told.findLast((message) => message.place === place)?.token ?? null;
const botsAt = async (side: OwnHomeFixture["local"]) => ((await side("GET", "/api/bots")).body.bots as WireBot[]);
/** The page's ask, once this computer's server has taken main's word over its port. */
async function make(body: unknown = {}): Promise<Response> {
  let answer = await page(`/api/places/${key}/bots`, { method: "POST", body: JSON.stringify(body) });
  for (let tries = 0; tries < 50 && answer.status === 404; tries += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); answer = await page(`/api/places/${key}/bots`, { method: "POST", body: JSON.stringify(body) }); }
  return answer;
}
function everyFile(dir: string, out: string[] = []): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const path = join(dir, name);
    let stats;
    try { stats = statSync(path); } catch { continue; }
    if (stats.isDirectory()) { if (name !== "node_modules") everyFile(path, out); } else if (stats.isFile() && stats.size < 20_000_000) out.push(path);
  }
  return out;
}
// The servers are still running: a file one removes between the listing and the read (an engine run's record) holds nothing.
function readKept(file: string): string {
  try { return readFileSync(file, "latin1"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

beforeAll(async () => {
  fx = await launchOwnHomeFixture();
  // Each side's New bot defaults say whose they are: the server's alone must reach its new bot.
  expect((await fx.local("PATCH", "/api/config", { features: { allPlaces: true }, newBotDefaults: { profile: { title: "This computer's default", soul: "This computer's own words." }, memory: {}, skills: [], routines: [] } })).status).toBe(200);
  mini = await fx.addServer("Mac mini");
  expect((await mini.as("PATCH", "/api/config", { newBotDefaults: { profile: { title: "The mini's default" }, memory: {}, skills: [], routines: [] } })).status).toBe(200);
  expect((await mini.as("POST", "/api/bots", { name: "Ada" })).status).toBe(201);

  const prefFile = join(fx.root, "places-together.json");
  writeFileSync(prefFile, JSON.stringify({ v: 1, on: true }));
  const local = (route: string, init: RequestInit = {}) => fetch(`${fx.desktopBase}${route}`, { ...init, headers: { ...init.headers as Record<string, string>, "x-openmausbot-desktop-owner": fx.ownerCapability } });
  chat = createPlaceChatMain({
    cloud: () => ({ origin: null, account: null, asleep: false }), grant: async () => { throw new Error("no Cloud here"); }, wake: async () => {},
    server: () => ({ postMessage: (message: unknown) => { told.push(message as Told); fx.tellDesktop(message as object); } }),
    fetch: fx.windowFetch,
    servers: { place: (place) => together.ownPlaces()?.place(place) ?? null, tunnel: () => null },
  });
  together = createPlacesTogether({
    pref: { read: () => JSON.parse(readFileSync(prefFile, "utf8")), write: (value: unknown) => writeFileSync(prefFile, JSON.stringify(value)) },
    cloud: () => ({ origin: null, account: null, asleep: false }), computer: () => "computer:/data", powerChecked: async () => false,
    local, cloudFetch: async () => { throw new Error("no Cloud here"); },
    shown: () => "computer", focused: () => true, openPlace: () => {}, send: () => {}, changed: () => {}, now: () => clock, startQuietMs: 0,
    inPlace: chat,
    own: { environments: () => [mini.place], tunnels: () => null, mine: () => null, home: () => null, seenFile: join(fx.root, "places-seen.json"), fetch: fx.windowFetch,
      newBotThere: async () => { throw new Error("the window must not go to the server"); } },
  });
  for (let tries = 0; tries < 20 && (await look()).places?.filter((place) => place.state === "ready").length !== 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  const server = together.state("computer").places!.find((place) => place.kind === "own-server");
  expect(server?.state).toBe("ready");
  key = server!.key;
}, hostTimeout(180_000));

afterAll(async () => {
  together?.close();
  await fx?.close();
});

it("makes a bot on the person's own server through this computer's server, with that server's defaults and nothing of this computer's, and opens it in place", async () => {
  const before = (await botsAt(fx.local)).length, onMini = (await botsAt(mini.as)).map((bot) => bot.id);
  // Before main readies a session, the server's key is no place this computer's server knows: nothing is made anywhere.
  expect(await codeOf(await page(`/api/places/${key}/bots`, { method: "POST", body: "{}" }))).toBe("place_unsupported");
  expect((await botsAt(mini.as)).map((bot) => bot.id)).toEqual(onMini);

  // The ＋ on the server's header: main readies its session and the window goes nowhere.
  expect(await together.newBot("computer", key)).toEqual({ place: key });
  const token = tokenOf(key)!;
  expect(token).toMatch(/^omb_sess_/);

  // Only the app's own window, only POST, only a name; My Cloud's key never.
  expect((await fetch(`${fx.desktopBase}/api/places/${key}/bots`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBeGreaterThanOrEqual(400);
  expect((await page(`/api/places/${key}/bots`, { method: "POST", body: "{}", headers: { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" } })).status).toBeGreaterThanOrEqual(400);
  expect((await page(`/api/places/${key}/bots`)).status).toBe(405);
  expect(await codeOf(await page("/api/places/cloud/bots", { method: "POST", body: "{}" }))).toBe("place_unsupported");
  expect(await codeOf(await page(`/api/places/${key}/bots`, { method: "POST", body: JSON.stringify({ soul: "This computer's own words." }) }))).toBe("place_unsupported");
  expect((await botsAt(mini.as)).map((bot) => bot.id)).toEqual(onMini);

  const made = await make();
  expect(made.status, await made.clone().text()).toBe(201);
  const text = await made.text();
  const { bot } = JSON.parse(text) as { bot: WireBot };
  expect(bot.id.startsWith(`${key}:`)).toBe(true);
  expect(bot.threadId.startsWith(`${key}:`)).toBe(true);

  // It is the server's bot alone, made with the server's own New bot defaults and its default model.
  const there = (await botsAt(mini.as)).find((one) => one.id === ownId(bot.id))!;
  expect(there).toBeDefined();
  expect(there.title).toBe("The mini's default");
  const { body: serverDefaults } = await mini.as("GET", "/api/bot-defaults");
  expect(there.modelSelection).toEqual(serverDefaults.modelSelection);
  const { body: soul } = await mini.as("GET", `/api/bots/${there.id}/soul`);
  expect(JSON.stringify(soul).includes("This computer's own words.")).toBe(false);
  expect((await botsAt(fx.local)).length).toBe(before);

  // It opens in place: main reads that server again once, and lists the new bot itself.
  expect(together.ownPlaces()!.row(key, there.id)).toBeNull();
  expect(await together.openInPlace("computer", there.id, { place: key })).toEqual({ ok: true });
  expect(together.ownPlaces()!.row(key, there.id)?.id).toBe(there.id);
  const opened = await page(`/api/bots/${encodeURIComponent(bot.id)}?messages=80`);
  expect(opened.status).toBe(200);
  const shown = await opened.text();
  expect((JSON.parse(shown) as { bot: WireBot }).bot).toMatchObject({ id: bot.id, name: there.name });

  // No page or file holds the session or the server's address.
  for (const secret of [token, mini.token, mini.base]) expect([text, shown, JSON.stringify(together.state("computer"))].join("\n").includes(secret), secret).toBe(false);
  for (const file of everyFile(fx.root)) expect(readKept(file).includes(token), file).toBe(false);
}, hostTimeout(180_000));

it("New bot on… names the saved server, and main finds the place itself; nothing else of a bot is opened by the new route", async () => {
  expect(await together.newBotInPlace("computer", mini.place.id)).toEqual({ place: key });
  expect(await together.newBotInPlace("computer", "not-saved")).toBeNull();
  expect(await together.newBotInPlace("cloud", mini.place.id)).toBeNull();
  const [ada] = (await botsAt(mini.as)).filter((one) => one.name === "Ada");
  // The bot's own settings, its deletion and a rename stay on the server's own page.
  expect(await codeOf(await page(`/api/bots/${key}:${ada!.id}`, { method: "PATCH", body: JSON.stringify({ name: "Eve" }) }))).toBe("place_unsupported");
  expect(await codeOf(await page(`/api/bots/${key}:${ada!.id}`, { method: "DELETE" }))).toBe("place_unsupported");
  expect((await page(`/api/places/${key}/bots/${ada!.id}`, { method: "POST", body: "{}" })).status).toBeGreaterThanOrEqual(400);
  expect((await botsAt(mini.as)).some((one) => one.name === "Ada")).toBe(true);
}, hostTimeout(180_000));
