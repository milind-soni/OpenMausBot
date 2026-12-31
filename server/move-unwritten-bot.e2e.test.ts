// A bot nobody has written to has nothing to move, and says so, end to end: made with New bot in the app's window, or
// through the API, to a server of the person's own and to My Cloud. After one message it goes. Main's own wiring (scripts/testing/cloud-send-fixture.ts); no network.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOwnPlaces } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; movedTo?: { state: string; team: { id: string } } };
let fx: CloudSendFixture, garage: Awaited<ReturnType<CloudSendFixture["addServer"]>>, own: ReturnType<typeof createOwnPlaces>, key: string;
beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-unwritten-${randomBytes(8).toString("hex")}`, env: { OMB_ENVIRONMENT_LABEL: "MacBook Air" } });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  garage = await fx.addServer("Garage");
  let seen: unknown = null;
  own = createOwnPlaces({
    environments: () => [garage.place], fetch: ((url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${garage.token}` } })) as typeof fetch,
    local: async (route: string, init: RequestInit = {}) => { const said = await fx.local(init.method ?? "GET", route, init.body ? JSON.parse(String(init.body)) : undefined); return Response.json(said.body, { status: said.status }); },
    seen: { read: () => seen, write: (value: unknown) => { seen = value; } }, rows: () => ({ bots: [], sections: [], newBot: false }), account: () => "person", switchedOn: () => true, focused: () => true, changed: () => {},
  } as never);
  fx.ownPlaces = () => own;
  await garageReady();
}, hostTimeout(120_000));
afterAll(async () => { own?.close(); await fx?.close(); });

async function garageReady() {
  for (let tries = 0; tries < 300; tries++) {
    own.look();
    await own.settled();
    const { places } = await fx.call<{ places: Array<{ key: string; name: string; state: string }> }>("place-move:state", "local");
    const found = places.find((place) => place.name === "Garage" && place.state === "ready");
    if (found) { key = found.key; return; }
    await sleep(100);
  }
  throw new Error("the server is not ready to take a bot");
}
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const where = async (id: string) => (await Promise.all(([["here", fx.local], ["cloud", fx.onCloud], ["garage", garage.as]] as const).map(async ([name, side]) => (live(await botOn(side, id)) ? name : "")))).filter(Boolean).join("+");
const greeting = async (side: Side, bot: Bot) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as Array<{ id: string }>).map((row) => row.id);

/** New bot in the window, by the page's own code, loaded as it runs: the app has a tsconfig of its own. */
async function fromWindow(): Promise<Bot> {
  const { makeNewBot } = await import(pathToFileURL(join(import.meta.dirname, "..", "src", "lib", "new-bot.ts")).href);
  const before = new Set(((await fx.local("GET", "/api/bots")).body.bots as Bot[]).map((bot) => bot.id)), errors: string[] = [];
  const request = async (path: string, init: RequestInit = {}) => {
    const said = await fx.local(init.method ?? "GET", path, init.body ? JSON.parse(String(init.body)) : undefined);
    if (said.status >= 400) throw new Error(`${path}: ${JSON.stringify(said.body)}`);
    return said.body;
  };
  await makeNewBot({ type: "newBot" }, [], (action: { type: string; message: string }) => { if (action.type === "error") errors.push(action.message); }, true, request);
  expect(errors).toEqual([]);
  return ((await fx.local("GET", "/api/bots")).body.bots as Bot[]).find((bot) => !before.has(bot.id))!;
}
const fromApi = async () => (await fx.local("POST", "/api/bots", { name: "Quill", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
const MADE = [["in the app's window", fromWindow], ["through the API", fromApi]] as const;

const TARGETS = [["a server", (id: string) => fx.call("place-move:start", "local", id, key), "garage"], ["My Cloud", (id: string) => fx.call("cloud-send:move-bots", "local", [id], { folder: false }), "cloud"]] as const;
const chosen = () => { const file = join(dirname(fx.journalFile), "bot-moves.json"); return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { moves: Array<{ bots: Bot[]; stopped?: boolean; error?: string }> }).moves : []; };
/** What the move says of the bot, once it stopped for good. */
const stopped = (id: string, there: string) => (there === "garage" ? fx.placeMove.views().filter((view) => view.bot.id === id && view.state === "refused") : chosen().filter((move) => move.stopped && move.bots.some((bot) => bot.id === id))).at(-1)?.error;

it.each(MADE.flatMap(([how, make]) => TARGETS.map(([to, move, there]) => [how, to, make, move, there] as const)))("made %s, to %s: it says that there is nothing to move yet, and after one message it goes", async (_how, _to, make, move, there) => {
  const bot = await make();
  await move(bot.id);
  await expect.poll(() => stopped(bot.id, there), { timeout: 30_000, interval: 50 }).toBe("These bots have nothing to move yet.");
  const [here, away] = [await botOn(fx.local, bot.id), await botOn(there === "garage" ? garage.as : fx.onCloud, bot.id)];
  expect([here?.movedTo, away], "it stays here, nothing holds it, and nothing was made there").toEqual([undefined, undefined]);

  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
  expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text: "Hello there.", threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => (await greeting(fx.local, bot)).length, { timeout: 60_000, interval: 50 }).toBeGreaterThan(2);
  await expect.poll(async () => { const now = await botOn(fx.local, bot.id) as Bot & { busy?: boolean; activity?: string }; return now.busy || now.activity === "working"; }, { timeout: 60_000, interval: 50 }).toBeFalsy();
  const rows = await greeting(fx.local, bot);
  await move(bot.id);
  await expect.poll(async () => (await botOn(fx.local, bot.id))?.movedTo?.state, { timeout: 60_000, interval: 50 }).toBe("moved");
  expect([await where(bot.id), await greeting(there === "garage" ? garage.as : fx.onCloud, bot)]).toEqual([there, rows]);
}, hostTimeout(180_000));
