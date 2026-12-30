// The Git project a bot works in, going along with its move, end to end and by the real engine: this computer's server and
// two servers of the person's own (scripts/testing/own-home-fixture.ts), with main's own wiring for the move
// (electron/place-move-main.mjs) and a real repository. What a project may hold and what is refused is in
// server/move-code/move-code.test.ts; here it is the move around it: out, back, carried on, stopped half-way, and with a
// place from before code went along. Disposable homes; no network; no Electron.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { installationOf } from "../electron/one-home-main.mjs";
import { createOwnPlaces, ownPlaceKey } from "../electron/own-places.mjs";
import { shownFolder } from "../electron/move-lending.mjs";
import { installPlaceMove } from "../electron/place-move-main.mjs";
import { launchOwnHomeFixture, type OwnHomeFixture, type OwnServer } from "../scripts/testing/own-home-fixture.ts";
import { commit, digest, PLAIN_GIT, put, repository, run, state } from "./move-code/testing.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = OwnHomeFixture["local"];
type Bot = { id: string; threadId: string; name: string; cwd?: string; hidden?: boolean; movedTo?: { state: string; back?: boolean } };
type View = { bot: { id: string }; state: string; code?: string; error?: string; project?: { how: string; folder: string; left?: string } };

let fx: OwnHomeFixture;
let garage: OwnServer, studio: OwnServer;
let garageKey = "", studioKey = "", laptopEnv = "";
let logs = "";
/** The servers that answer as one from before code went along. */
const older = new Set<OwnServer>();
/** Runs once, just before main tells the server a bot leaves to switch. */
let atSwitch: (() => Promise<unknown>) | null = null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const described = async (base: string) => (await (await fetch(`${base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string; capabilities: Record<string, number> };
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const idle = async (side: Side) => (await side("GET", "/api/bots")).body.bots.every((entry: { activity?: string; busy?: boolean }) => entry.activity !== "working" && !entry.busy);
const rows = async (side: Side, threadId: string) => ((await side("GET", `/api/threads/${threadId}/messages?limit=500`)).body?.messages ?? []) as Array<{ role: string; text?: string }>;
async function turn(side: Side, bot: Bot, text: string) {
  const before = (await rows(side, bot.threadId)).length;
  expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => await idle(side) && (await rows(side, bot.threadId)).length >= before + 2, { timeout: 60_000, interval: 100 }).toBe(true);
  expect(failedTurns((await rows(side, bot.threadId)).slice(before))).toEqual([]);
}
/** The folder the last turn on a server ran in, as its command line saw it. */
const ranIn = (server: OwnServer) => realpathSync((JSON.parse(readFileSync(dumpOf(server.name), "utf8")) as { cwd: string }).cwd);
const dumpOf = (name: string) => join(fx.root, `${name.split(" ")[0]}-turn.json`);

interface Main {
  moves: ReturnType<typeof installPlaceMove>;
  own: ReturnType<typeof createOwnPlaces>;
  page(channel: string, ...args: unknown[]): Promise<any>;
  beforeJournalWrite: ((value: any) => void) | null;
  close(): void;
}
let main: Main;
function wire(): Main {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const hooks: Pick<Main, "beforeJournalWrite"> = { beforeJournalWrite: null };
  // An app that was killed asks nothing more of anyone.
  let dead = false;
  const alive = () => { if (dead) throw new Error("killed"); };
  const file = (name: string) => ({
    read: () => { try { return JSON.parse(readFileSync(join(fx.root, name), "utf8")); } catch { return null; } },
    write: (value: unknown) => {
      alive();
      try { if (name === "place-moves.json") hooks.beforeJournalWrite?.(value); } catch (error) { dead = true; throw error; }
      writeFileSync(join(fx.root, `${name}.tmp`), JSON.stringify(value ?? null));
      renameSync(join(fx.root, `${name}.tmp`), join(fx.root, name));
    },
  });
  const localRequest = async (route: string, init: RequestInit = {}) => { alive(); return fetch(`${fx.desktopBase}${route}`, { ...init, headers: { ...init.headers as Record<string, string>, "x-openmausbot-desktop-owner": fx.ownerCapability } }); };
  const windowFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    alive();
    if (atSwitch && String(init.body).includes('"state":"place-moved"')) { const work = atSwitch; atSwitch = null; await work(); }
    const old = [...older].some((server) => String(url).startsWith(`${server.base}/`));
    if (old && /\/api\/bot-moves\/[\w-]+\/code/u.test(String(url))) return Response.json({ error: "not found" }, { status: 404 });
    const said = await fx.windowFetch(url, init);
    if (!old || !String(url).endsWith("/.well-known/openmausbot/environment")) return said;
    const { capabilities: { botCode: _, ...capabilities }, ...rest } = await said.json() as { capabilities: Record<string, number> };
    return Response.json({ ...rest, capabilities });
  }) as typeof fetch;
  const own = createOwnPlaces({
    environments: () => [garage.place, studio.place], fetch: windowFetch, local: localRequest, seen: file("places-seen.json"),
    rows: () => ({ bots: [], sections: [], newBot: false }), account: () => "person", switchedOn: () => true, focused: () => true, changed: () => {},
  });
  const moves = installPlaceMove({
    ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => { handlers.set(channel, handler); } }, cloudPage: () => "local",
    localRequest, fetch: windowFetch, ownPlaces: () => own, installation: async () => installationOf(laptopEnv),
    journal: file("place-moves.json"), sendState: (name: string) => file(name), log: (line: string) => { logs += `[main] ${line}\n`; }, lookMs: 50,
    timers: { set: (work: () => void, ms: number) => setTimeout(work, Math.min(ms, 250)), clear: clearTimeout },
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
  const want = [garageKey, studioKey].sort().join(","), listed = () => (main.own.places() ?? []).map((place: { key: string }) => place.key).sort().join(",");
  for (let tries = 0; tries < 200 && listed() !== want; tries++) { main.own.look(); await main.own.settled(); await sleep(100); }
  if (listed() !== want) throw new Error(`places listed: ${listed()}`);
}
const view = (botId: string) => (main.moves.views() as View[]).find((entry) => entry.bot.id === botId) ?? null;
const settled = (botId: string, states: string[]) => expect.poll(() => view(botId)?.state ?? "gone", { timeout: 120_000, interval: 50 }).toSatisfy((said: string) => states.includes(said));
async function where(botId: string) {
  const found = await Promise.all(([["computer", fx.local], ["garage", garage.as], ["studio", studio.as]] as const).map(async ([name, side]) => (live(await botOn(side, botId)) ? name : "")));
  return found.filter(Boolean).join("+") || "none";
}
async function watching(botId: string, work: () => Promise<unknown>): Promise<string[]> {
  const seen = new Set<string>();
  let on = true;
  const loop = (async () => { while (on) { seen.add(await where(botId).catch(() => "?")); await sleep(25); } })();
  try { await work(); return [...seen]; } finally { on = false; await loop; }
}
const twice = (seen: string[]) => seen.filter((at) => at.includes("+"));
/** The step the person reads, and their yes. */
async function agree(bot: Bot, key: string): Promise<{ goes: boolean; lines: string[] } | null> {
  const facts = await main.page("place-move:facts", bot.id, key);
  expect(await main.page("place-move:start", bot.id, key)).toEqual({ started: true });
  return facts.code;
}
async function moveTo(bot: Bot, key: string) {
  const code = await agree(bot, key);
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id), `${JSON.stringify(view(bot.id))}\n${logs.slice(-3000)}`).toMatchObject({ state: "done" });
  const { project } = view(bot.id)!;
  await main.page("place-move:seen", bot.id);
  return { code, project };
}

/** A bot of this computer that has worked in a project with work of every kind in it. */
async function working(name: string): Promise<{ bot: Bot; src: string }> {
  const src = repository(join(fx.root, "projects", name.toLowerCase()));
  put(src, ".gitignore", "ignored/\n.env\n");
  commit(src, "ignore");
  run(src, "remote", "add", "origin", "https://person:never-carried@git.example.test/project.git");
  put(src, "a.txt", "one\nstaged\n"); run(src, "add", "a.txt");
  put(src, "a.txt", "one\nstaged\nedited\n");
  put(src, "new.txt", "new\n");
  put(src, "ignored/build.txt", "stays"); put(src, ".env", "SECRET=never-carried");
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: src })).status).toBe(200);
  await turn(fx.local, bot, `Hello ${name}.`);
  return { bot, src };
}
const projectsOn = (dataDir: string, bot: Bot) => join(dataDir, "workspaces", bot.id, "moved-projects");
const under = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);
/** Nothing of a carrying is left on any of the three: removed as soon as the move is over. */
const tidy = (bot: Bot) => expect.poll(() => [fx.desktopDataDir, garage.dataDir, studio.dataDir].flatMap((dataDir) => [join(projectsOn(dataDir, bot), ".arriving"), join(dataDir, "tmp", "move-code")])
  .flatMap((folder) => under(folder).map((name) => join(folder, name))), { timeout: 30_000, interval: 50 }).toEqual([]);
/** A folder here, as main names it to the page. */
const named = (folder: string) => shownFolder(folder, homedir());
const GOES = (folder: string) => `The code in ${folder} goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.`;
const status = (folder: string) => { const { head, branch, status: said } = state(folder); return { head, branch, status: said.split("\n") }; };

beforeAll(async () => {
  fx = await launchOwnHomeFixture({ env: PLAIN_GIT });
  garage = await fx.addServer("Garage server", { ...PLAIN_GIT, FAKE_CLAUDE_DUMP: dumpOf("Garage") });
  studio = await fx.addServer("Studio", { ...PLAIN_GIT, FAKE_CLAUDE_DUMP: dumpOf("Studio") });
  const [garageEnv, studioEnv, mine] = await Promise.all([garage.base, studio.base, fx.desktopBase].map(described));
  [garageKey, studioKey, laptopEnv] = [ownPlaceKey(garageEnv!.environmentId), ownPlaceKey(studioEnv!.environmentId), mine!.environmentId];
  for (const place of [garageEnv, studioEnv, mine]) expect(place!.capabilities.botCode).toBe(1);
  main = wire();
  await placesKnown();
}, hostTimeout(240_000));
afterAll(async () => { main?.close(); await fx?.close(); });
afterEach((context) => { older.clear(); if (context.task.result?.state === "fail") console.log(logs.slice(-4000), fx.logs().slice(-4000)); });

it("out to a server, on to another and back: the bot works in a checkout of its own there, and its folder here is brought up to date", async () => {
  const { bot, src } = await working("Rover");
  const was = status(src), before = digest(src);
  let moved: Awaited<ReturnType<typeof moveTo>>;
  expect(twice(await watching(bot.id, async () => { moved = await moveTo(bot, garageKey); }))).toEqual([]);
  expect(moved!.code).toMatchObject({ goes: true, lines: [GOES(named(src))] });
  expect(digest(src), "the folder here is as it was, to the byte").toBe(before);
  const there = join(projectsOn(garage.dataDir, bot), "rover");
  expect((await botOn(garage.as, bot.id))?.cwd).toBe(there);
  expect(status(there)).toEqual(was);
  expect(readFileSync(join(there, "a.txt"), "utf8")).toBe("one\nstaged\nedited\n");
  expect([existsSync(join(there, ".env")), existsSync(join(there, "ignored"))]).toEqual([false, false]);
  expect(run(there, "remote", "get-url", "origin").trim()).toBe("https://git.example.test/project.git");
  await tidy(bot);
  await turn(garage.as, bot, "Go on there.");
  expect(ranIn(garage), "the chat it had goes on in the new checkout").toBe(realpathSync(there));

  // Work there, then on to the studio with this computer between the two.
  commit(there, "from the garage");
  put(there, "a.txt", "edited in the garage\n");
  const garageWas = status(there), left = digest(there);
  const onward = await moveTo(bot, studioKey);
  expect(onward.code).toMatchObject({ goes: true, lines: [GOES("rover")] });
  const next = join(projectsOn(studio.dataDir, bot), "rover");
  expect(status(next)).toEqual(garageWas);
  expect(digest(there), "what it leaves stays as it was").toBe(left);
  expect(under(projectsOn(fx.desktopDataDir, bot)), "nothing of it is kept here").toEqual([]);
  await tidy(bot);
  await turn(studio.as, bot, "And here.");
  expect(ranIn(studio)).toBe(realpathSync(next));

  // Back: the folder here still has the edits the bot left with, so it is not a clean one and nothing in it changes.
  const kept = digest(src), home = await moveTo(bot, "computer");
  const mine = join(projectsOn(fx.desktopDataDir, bot), "rover");
  expect(home.project).toEqual({ how: "own", folder: named(mine), left: named(src) });
  expect(digest(src)).toBe(kept);
  expect(status(mine)).toEqual(garageWas);
  expect((await botOn(fx.local, bot.id))?.cwd).toBe(mine);
  await tidy(bot);
  await turn(fx.local, bot, "Home again.");
}, hostTimeout(400_000));

it("another folder of the same name, which the bot works in since the step, goes nowhere before the person saw the step again", async () => {
  const { bot } = await working("Twin");
  await moveTo(bot, garageKey);
  await tidy(bot);
  const other = repository(join(garage.dataDir, "second", "twin"));
  expect((await main.page("place-move:facts", bot.id, studioKey)).code).toMatchObject({ goes: true, lines: [GOES("twin")] });
  expect((await garage.as("PATCH", `/api/bots/${bot.id}`, { cwd: other })).status).toBe(200);
  await main.page("place-move:start", bot.id, studioKey);
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id)).toMatchObject({ state: "refused", error: `Twin didn't move, because what would go along has changed. ${GOES("twin")} To move Twin with it, start the move again.` });
  expect([await where(bot.id), await botOn(studio.as, bot.id)]).toEqual(["garage", undefined]);
  await main.page("place-move:cancel", bot.id);
  await expect.poll(() => view(bot.id), { timeout: 30_000, interval: 25 }).toBeNull();
  expect((await moveTo(bot, studioKey)).code?.goes).toBe(true);
  expect(state(join(projectsOn(studio.dataDir, bot), "twin")).head).toBe(state(other).head);
  await tidy(bot);
}, hostTimeout(300_000));

it("back to a clean folder: the commits and edits made away are in it, and the bot works in it again", async () => {
  const { bot, src } = await working("Juno");
  commit(src, "all in");
  await moveTo(bot, garageKey);
  const there = join(projectsOn(garage.dataDir, bot), "juno");
  put(there, "away.txt", "from away\n"); commit(there, "away");
  put(there, "draft.txt", "not committed\n");
  const { project } = await moveTo(bot, "computer");
  expect(project).toEqual({ how: "forward", folder: named(src) });
  expect((await botOn(fx.local, bot.id))?.cwd).toBe(src);
  expect(run(src, "log", "-1", "--format=%s").trim()).toBe("away");
  expect(status(src)).toEqual(status(there));
  expect([readFileSync(join(src, ".env"), "utf8"), readFileSync(join(src, "ignored", "build.txt"), "utf8")], "what stayed here is still here").toEqual(["SECRET=never-carried", "stays"]);
  await tidy(bot);
  expect(under(projectsOn(fx.desktopDataDir, bot))).toEqual([]);
}, hostTimeout(300_000));

/** Starts the move, and has the app killed as it reaches `point` (the write that would say so never lands). */
async function killedAt(bot: Bot, key: string, point: string) {
  let killed = false;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (killed || (["placed", "switching", "teamDone"].includes(point) ? Boolean(move?.[point]) : move?.phase === point)) { killed = true; throw new Error("killed"); }
  };
  return watching(bot.id, async () => {
    await agree(bot, key);
    await expect.poll(() => killed, { timeout: 90_000, interval: 25 }).toBe(true);
    main.close();
  });
}
const POINTS = ["freeze", "final", "check", "switch", "placed", "switching", "teamDone", "done"] as const;
it.each(POINTS)("going out, the app killed as the move reaches %s goes on from its journal with one live bot and one whole checkout", async (point) => {
  const { bot, src } = await working(`Out-${point}`), was = status(src), before = digest(src);
  const first = await killedAt(bot, garageKey, point);
  await fx.relaunch({ kill: true });
  main = wire();
  await placesKnown();
  const second = await watching(bot.id, async () => { await main.moves.kick(); await settled(bot.id, ["done", "failed", "refused"]); });
  expect(view(bot.id), logs.slice(-3000)).toMatchObject({ state: "done" });
  expect(twice([...first, ...second])).toEqual([]);
  expect(await where(bot.id)).toBe("garage");
  const cwd = (await botOn(garage.as, bot.id))!.cwd!;
  expect(under(projectsOn(garage.dataDir, bot)).filter((name) => name !== ".arriving"), "one checkout").toEqual([basename(cwd)]);
  expect(status(cwd)).toEqual(was);
  expect(digest(src)).toBe(before);
  await tidy(bot);
  await main.page("place-move:seen", bot.id);
}, hostTimeout(240_000));

it.each(["placed", "switching", "teamDone"] as const)("coming back, the app killed as the move reaches %s brings the folder up to date once", async (point) => {
  const { bot, src } = await working(`Back-${point}`);
  commit(src, "all in");
  await moveTo(bot, garageKey);
  const there = (await botOn(garage.as, bot.id))!.cwd!;
  put(there, "away.txt", "away\n"); commit(there, "away");
  put(there, "draft.txt", "draft\n");
  const first = await killedAt(bot, "computer", point);
  await fx.relaunch({ kill: true });
  main = wire();
  await placesKnown();
  const second = await watching(bot.id, async () => { await main.moves.kick(); await settled(bot.id, ["done", "failed", "refused"]); });
  expect(view(bot.id), logs.slice(-3000)).toMatchObject({ state: "done", project: { folder: named(src) } });
  expect(twice([...first, ...second])).toEqual([]);
  expect((await botOn(fx.local, bot.id))?.cwd).toBe(src);
  expect(status(src)).toEqual(status(there));
  await tidy(bot);
  expect(under(projectsOn(fx.desktopDataDir, bot))).toEqual([]);
  await main.page("place-move:seen", bot.id);
}, hostTimeout(300_000));

it.each(["copy", "freeze", "final", "check", "switch"] as const)("cancelled at %s: the bot goes on here in its own folder, and nothing of its code is left there", async (point) => {
  const { bot, src } = await working(`Stay-${point}`), before = digest(src);
  let asked = false, answered: boolean | null = null;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (asked || move?.phase !== point) return;
    asked = true;
    setImmediate(() => { void main.page("place-move:cancel", bot.id).then((said) => { answered = said.cancelled; }); });
  };
  const seen = await watching(bot.id, async () => { await agree(bot, garageKey); await expect.poll(() => view(bot.id) === null && answered !== null, { timeout: 90_000, interval: 25 }).toBe(true); });
  main.beforeJournalWrite = null;
  expect(answered).toBe(true);
  expect(seen.filter((at) => at.includes("garage"))).toEqual([]);
  expect(await where(bot.id)).toBe("computer");
  expect((await botOn(fx.local, bot.id))?.cwd).toBe(src);
  expect(digest(src)).toBe(before);
  await tidy(bot);
}, hostTimeout(240_000));

it("coming back, cancelled or let go of before the switch: the clean folder here is as it was, to the byte, and brought up to date by the move that ends well", async () => {
  const { bot, src } = await working("Turner");
  commit(src, "all in");
  await moveTo(bot, garageKey);
  const there = (await botOn(garage.as, bot.id))!.cwd!;
  put(there, "away.txt", "away\n"); commit(there, "away");
  put(there, "draft.txt", "draft\n");
  const before = digest(src);
  let asked = false, answered: boolean | null = null;
  main.beforeJournalWrite = (value) => {
    if (asked || (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id)?.phase !== "switch") return;
    asked = true;
    setImmediate(() => { void main.page("place-move:cancel", bot.id).then((said) => { answered = said.cancelled; }); });
  };
  await agree(bot, "computer");
  await expect.poll(() => view(bot.id) === null && answered !== null, { timeout: 90_000, interval: 25 }).toBe(true);
  main.beforeJournalWrite = null;
  expect([answered, await where(bot.id), digest(src)]).toEqual([true, "garage", before]);
  await tidy(bot);

  // The garage lets go of the bot at the last moment, and it works on before the next try.
  atSwitch = () => garage.as("DELETE", `/api/bot-moves/${bot.id}`);
  await agree(bot, "computer");
  await settled(bot.id, ["failed", "done", "refused"]);
  expect(atSwitch, "it had come as far as the switch").toBeNull();
  expect(view(bot.id), logs.slice(-3000)).toMatchObject({ state: "failed" });
  expect([await where(bot.id), digest(src)]).toEqual(["garage", before]);
  put(there, "more.txt", "more\n"); commit(there, "more");
  await main.page("place-move:retry");
  await settled(bot.id, ["done", "refused"]);
  expect(view(bot.id), logs.slice(-3000)).toMatchObject({ state: "done", project: { how: "forward", folder: named(src) } });
  expect(status(src)).toEqual(status(there));
  await tidy(bot);
  await main.page("place-move:seen", bot.id);
}, hostTimeout(300_000));

it.each([
  ["this computer let go of its line", async (bot: Bot) => { await fx.local("DELETE", `/api/bot-moves/${bot.id}`); }, "forward"],
  ["the copy that came is gone", async (bot: Bot) => { rmSync(join(projectsOn(fx.desktopDataDir, bot), ".arriving"), { recursive: true, force: true }); }, null],
] as const)("coming back, %s as the server switched: the bot is live here all the same, never nowhere", async (what, happens, how) => {
  const { bot, src } = await working(what.includes("line") ? "Liner" : "Loser");
  commit(src, "all in");
  await moveTo(bot, garageKey);
  const there = (await botOn(garage.as, bot.id))!.cwd!;
  put(there, "away.txt", "away\n"); commit(there, "away");
  const before = digest(src);
  atSwitch = () => happens(bot);
  const { project } = await moveTo(bot, "computer");
  expect(await where(bot.id)).toBe("computer");
  expect(project).toEqual(how ? { how, folder: named(src) } : { how: "stayed" });
  if (!how) expect(digest(src)).toBe(before);
  expect((await botOn(fx.local, bot.id))?.cwd).toBe(src);
}, hostTimeout(240_000));

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("coming back, with code that can't be put here: the bot is live here without it, and its line says where the code is", async () => {
  const { bot, src } = await working("Shut");
  commit(src, "all in");
  await moveTo(bot, garageKey);
  const there = (await botOn(garage.as, bot.id))!.cwd!;
  put(there, "away.txt", "away\n"); commit(there, "away");
  const before = digest(src), arriving = join(projectsOn(fx.desktopDataDir, bot), ".arriving");
  let shut = "";
  atSwitch = async () => { shut = join(arriving, readdirSync(arriving)[0]!); chmodSync(shut, 0o555); };
  const { project } = await moveTo(bot, "computer");
  if (existsSync(shut)) chmodSync(shut, 0o755);
  expect(project).toEqual({ how: "stayed" });
  expect(await where(bot.id)).toBe("computer");
  expect(digest(src)).toBe(before);
  expect((await botOn(fx.local, bot.id))?.cwd).toBe(src);
  expect(existsSync(join(there, "away.txt"))).toBe(true);
}, hostTimeout(240_000));

it("the place it leaves let go of the bot before the switch: nothing switches, and the next try carries the code as it is then", async () => {
  const { bot } = await working("Sleeper");
  await moveTo(bot, garageKey);
  const there = (await botOn(garage.as, bot.id))!.cwd!;
  await killedAt(bot, studioKey, "switch");
  expect((await garage.as("DELETE", `/api/bot-moves/${bot.id}`)).status).toBe(200);
  put(there, "meanwhile.txt", "written while the laptop slept\n"); commit(there, "meanwhile");
  main = wire();
  await placesKnown();
  await main.moves.kick();
  await settled(bot.id, ["failed", "done", "refused"]);
  expect(view(bot.id)).toMatchObject({ state: "failed" });
  expect(await where(bot.id)).toBe("garage");
  await main.page("place-move:retry");
  await settled(bot.id, ["done", "refused"]);
  expect(view(bot.id), logs.slice(-3000)).toMatchObject({ state: "done" });
  const next = (await botOn(studio.as, bot.id))!.cwd!;
  expect(status(next)).toEqual(status(there));
  expect(existsSync(join(next, "meanwhile.txt"))).toBe(true);
  await tidy(bot);
  await main.page("place-move:seen", bot.id);
}, hostTimeout(300_000));

it("a server from before code went along: the step says so, and the bot moves as it did", async () => {
  const { bot, src } = await working("Vintage"), before = digest(src);
  older.add(garage);
  const { code } = await moveTo(bot, garageKey);
  expect(code).toEqual({ goes: false, lines: [`${named(src)} stays where it is: Garage server needs an update first.`] });
  expect(await where(bot.id)).toBe("garage");
  expect(under(projectsOn(garage.dataDir, bot))).toEqual([]);
  expect(digest(src)).toBe(before);
}, hostTimeout(180_000));

it("code that can't go any more after the yes stops the move with nothing changed, and the bot can still go without it", async () => {
  const { bot } = await working("Merger");
  expect((await main.page("place-move:facts", bot.id, garageKey)).code.goes).toBe(true);
  // It works in another folder by then, which is the one that is spoken of.
  const src = repository(join(fx.root, "projects", "merger-second"));
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: src })).status).toBe(200);
  writeFileSync(join(src, ".git", "MERGE_HEAD"), `${run(src, "rev-parse", "HEAD").trim()}\n`);
  const before = digest(src);
  await main.page("place-move:start", bot.id, garageKey);
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id)).toMatchObject({ state: "refused", code: "code",
    error: `Merger didn't move, because its code can't go along any more. ${named(src)} stays where it is: a merge or rebase in it isn't finished. To move Merger without it, start the move again.` });
  expect(await where(bot.id)).toBe("computer");
  expect(await botOn(garage.as, bot.id), "nothing was copied").toBeUndefined();
  await main.page("place-move:cancel", bot.id);
  await expect.poll(() => view(bot.id), { timeout: 30_000, interval: 25 }).toBeNull();
  const { code } = await moveTo(bot, garageKey);
  expect(code).toEqual({ goes: false, lines: [`${named(src)} stays where it is: a merge or rebase in it isn't finished.`] });
  expect(await where(bot.id)).toBe("garage");
  expect(digest(src)).toBe(before);
  await tidy(bot);
}, hostTimeout(240_000));

it("code the server has gone on with since the yes stops the move, and the bot goes the next time without it; another project there goes", async () => {
  const { bot } = await working("Ahead");
  await moveTo(bot, garageKey);
  await moveTo(bot, "computer");
  const there = join(projectsOn(garage.dataDir, bot), "ahead"), mine = (await botOn(fx.local, bot.id))!.cwd!;
  expect((await main.page("place-move:facts", bot.id, garageKey)).code.goes).toBe(true);
  put(there, "later.txt", "later\n");
  const tip = commit(there, "later"), before = digest(mine);
  await main.page("place-move:start", bot.id, garageKey);
  await settled(bot.id, ["done", "failed", "refused"]);
  const stays = `${named(mine)} stays where it is: Garage server has commits on main that it doesn't.`;
  expect(view(bot.id)).toMatchObject({ state: "refused", code: "code", error: `Ahead didn't move, because its code can't go along any more. ${stays} To move Ahead without it, start the move again.` });
  await main.page("place-move:cancel", bot.id);
  await expect.poll(() => view(bot.id), { timeout: 30_000, interval: 25 }).toBeNull();
  expect((await moveTo(bot, garageKey)).code).toEqual({ goes: false, lines: [stays] });
  expect(await where(bot.id)).toBe("garage");
  expect([digest(mine), run(there, "rev-parse", "HEAD").trim()]).toEqual([before, tip]);
  await moveTo(bot, "computer");

  const other = repository(join(fx.root, "projects", "elsewhere"));
  run(other, "commit", "-q", "--amend", "-m", "another beginning");
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: other })).status).toBe(200);
  expect((await moveTo(bot, garageKey)).code?.goes).toBe(true);
  expect(run(join(projectsOn(garage.dataDir, bot), "elsewhere"), "log", "-1", "--format=%s").trim()).toBe("another beginning");
  expect(run(there, "rev-parse", "HEAD").trim()).toBe(tip);
  await tidy(bot);
}, hostTimeout(240_000));

it("code that fails each time it is carried stops the move, which then says the code stays, and the bot goes without it", async () => {
  const { bot, src } = await working("Stubborn"), before = digest(src);
  // Where its code would arrive there is something no move can write into.
  mkdirSync(join(garage.dataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(projectsOn(garage.dataDir, bot), "in the way");
  expect((await agree(bot, garageKey))?.goes).toBe(true);
  await settled(bot.id, ["done", "failed"]);
  expect(view(bot.id)).toMatchObject({ state: "failed" });
  expect(await where(bot.id)).toBe("computer");
  await expect.poll(async () => { if (view(bot.id)?.state === "failed") await main.page("place-move:retry"); return view(bot.id)?.state; }, { timeout: 60_000, interval: 250 }).toBe("refused");
  const stays = `${named(src)} stays where it is: taking its code to Garage server didn't work.`;
  expect(view(bot.id)).toMatchObject({ state: "refused", code: "code", error: `Stubborn didn't move, because its code can't go along any more. ${stays} To move Stubborn without it, start the move again.` });
  expect(await where(bot.id)).toBe("computer");
  await main.page("place-move:cancel", bot.id);
  await expect.poll(() => view(bot.id), { timeout: 30_000, interval: 25 }).toBeNull();
  const { code } = await moveTo(bot, garageKey);
  expect(code).toEqual({ goes: false, lines: [stays] });
  expect(await where(bot.id)).toBe("garage");
  expect(digest(src)).toBe(before);
}, hostTimeout(240_000));

it("a file of settings in older commits goes with them, and the step says so", async () => {
  const { bot, src } = await working("Archive");
  put(src, "config/prod.env.bak", "KEY=1"); run(src, "add", "config"); run(src, "commit", "-qm", "by mistake"); run(src, "rm", "-q", "config/prod.env.bak"); run(src, "commit", "-qm", "taken out");
  expect((await main.page("place-move:facts", bot.id, garageKey)).code).toMatchObject({ goes: true, lines: [GOES(named(src)), `Older commits in ${named(src)} contain config/prod.env.bak, and those go along.`] });
}, hostTimeout(60_000));

it("a step that could not be read says nothing of the code, and takes back what an earlier one said", async () => {
  const { bot } = await working("Twice");
  expect((await main.page("place-move:facts", bot.id, garageKey)).code.goes).toBe(true);
  expect(await main.page("place-move:facts", bot.id, "s00000000")).toBeNull();
  await main.page("place-move:start", bot.id, garageKey);
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(view(bot.id)?.state).toBe("done");
  expect(under(projectsOn(garage.dataDir, bot))).toEqual([]);
}, hostTimeout(120_000));

it("a bot with no folder says nothing of code, and one in a folder that is no project says it stays", async () => {
  const plain = (await fx.local("POST", "/api/bots", { name: "Plain", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  expect((await main.page("place-move:facts", plain.id, garageKey)).code).toBeNull();
  const folder = join(fx.root, "projects", "papers");
  mkdirSync(folder, { recursive: true });
  expect((await fx.local("PATCH", `/api/bots/${plain.id}`, { cwd: folder })).status).toBe(200);
  expect((await main.page("place-move:facts", plain.id, garageKey)).code).toEqual({ goes: false, lines: [`${named(folder)} stays where it is: it isn't a Git project with a commit.`] });
}, hostTimeout(60_000));
