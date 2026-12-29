// Copy my bots to My Cloud, end to end: this computer's server and a Cloud home (scripts/testing/cloud-send-fixture.ts)
// with main's own wiring between them and the connected-apps service with a fake app provider behind it. The copy arrives
// with every automation switched off, this computer's own files stay byte for byte what they were, and a second copy
// adds nothing. Disposable homes; no network.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const PASSWORD = `fake-password-${hex(8)}`;
const OPENROUTER_KEY = `sk-or-v1-fake-${hex(8)}`;
const CLIENT_SECRET = `fake-client-secret-${hex(8)}`;
const ACCESS = `fake-access-${hex(8)}`;
const REFRESH = `fake-refresh-${hex(8)}`;
const LINEAR_URL = "https://mcp.linear.example.test/mcp";

let broker: BrokerFake;
let fx: CloudSendFixture;

beforeAll(async () => {
  broker = await startBrokerFake();
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-copy-${hex(8)}`, broker });
}, hostTimeout(90_000));
afterAll(async () => {
  await fx?.close();
  await broker?.close();
});

type Side = CloudSendFixture["local"];
const dataDir = (side: "desktop" | "cloud") => join(fx.root, side, ".openmausbot");
const idle = async (side: Side) => (await side("GET", "/api/bots")).body.bots.every((entry: { activity?: string; busy?: boolean }) => entry.activity !== "working" && !entry.busy);
const messages = async (side: Side, threadId: string) => ((await side("GET", `/api/threads/${threadId}/messages?limit=500`)).body.messages ?? []) as Array<{ id: string; text?: string }>;
async function turn(side: Side, bot: { id: string; threadId: string }, text: string) {
  const before = (await messages(side, bot.threadId)).length;
  expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => await idle(side) && (await messages(side, bot.threadId)).length >= before + 2, { timeout: 60_000, interval: 100 }).toBe(true);
  expect(failedTurns((await messages(side, bot.threadId)).slice(before))).toEqual([]);
}

/** This computer's stores a move would change: its sign-ins and every automation. Each file's bytes, hashed. The app
 * events' store without what its own server keeps writing there as it asks the connected-apps service (when it last
 * asked, and the day's counts). */
const HOME_STORES = /^(mcp-oauth|mcp-servers|routines|routine-runs|webhooks|app-triggers|calendar-calls|logins|vault)[\w.-]*\.json$/u;
function homeStores() {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dataDir("desktop")).sort()) {
    const file = join(dataDir("desktop"), name);
    if (!HOME_STORES.test(name) || !statSync(file).isFile()) continue;
    const bytes = name === "app-triggers.json" ? JSON.stringify(JSON.parse(readFileSync(file, "utf8")), (key, value) => (["syncedAt", "drops", "skipped", "cursor"].includes(key) ? undefined : value)) : readFileSync(file);
    out[name] = createHash("sha256").update(bytes).digest("hex");
  }
  return out;
}
/** Every file under this computer's data folder, hashed: its settings and keys, bots, chats, logins, sign-ins, memory
 * and files. Left out is only what its own running server writes by itself whether or not anything is copied
 * (`OWN_UPKEEP`: memory upkeep's queue, which engines it last found, the record of its own store checks, the engines it started and started ahead (engine-records.ts, engine prestart), the engine registry's database, which it rewrites with no copy running, database journals and logs); the app events' store is read as in homeStores. */
const OWN_UPKEEP = /(?:^|\/)(?:memory-capture-pending\.json|providers\/engine-status\.json|registry-history\.json|registry\.db|engine-launches\.json|engine-runs\/.*|[^/]+\.(?:db-wal|db-shm|log|tmp)|logs\/.*)$/u;
function homeFolder() {
  const out: Record<string, string> = {};
  const walk = (folder: string, under: string) => {
    for (const name of readdirSync(folder).sort()) {
      const file = join(folder, name), path = under ? `${under}/${name}` : name;
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) { walk(file, path); continue; }
      if (!stat.isFile() || OWN_UPKEEP.test(path)) continue;
      const bytes = path === "app-triggers.json" ? JSON.stringify(JSON.parse(readFileSync(file, "utf8")), (key, value) => (["syncedAt", "drops", "skipped", "cursor"].includes(key) ? undefined : value)) : readFileSync(file);
      out[path] = createHash("sha256").update(bytes).digest("hex");
    }
  };
  walk(dataDir("desktop"), "");
  return out;
}
/** What this computer says of its own automations and bots, as its pages read them. */
async function homeSays() {
  const { local } = fx;
  const routines = (await local("GET", "/api/routines")).body.routines as Array<Record<string, unknown>>;
  return {
    routines: routines.map((entry) => ({ id: entry.id, enabled: entry.enabled, nextRunAt: entry.nextRunAt })),
    webhooks: ((await local("GET", "/api/webhooks")).body.webhooks as Array<Record<string, unknown>>).map((entry) => ({ id: entry.id, enabled: entry.enabled, endpointId: entry.endpointId })),
    calls: ((await local("GET", "/api/calendar-calls")).body.calls as Array<Record<string, unknown>>).map((entry) => ({ id: entry.id, nextRunAt: entry.nextRunAt })),
    triggers: ((await local("GET", "/api/app-triggers")).body.triggers as Array<Record<string, unknown>>).map((entry) => ({ id: entry.id, enabled: entry.enabled })),
    bots: ((await local("GET", "/api/bots")).body.bots as Array<Record<string, unknown>>).map((entry) => ({ id: entry.id, name: entry.name, movedTo: entry.movedTo ?? null, hidden: entry.hidden ?? false })),
    frozen: (await local("GET", "/api/move/freeze")).body.frozen,
    linear: ((await local("GET", "/api/mcp/servers")).body.servers as Array<{ name: string; auth?: string }>).find((server) => server.name === "linear")?.auth,
  };
}
const instances = () => [...broker.harness.composio.instances.values()].map((entry) => ({ id: entry.id, off: entry.disabled_at !== null }));
/** A copy asked the way the page asks it, waited for. */
async function copyNow() {
  await fx.call("cloud-copy:start", "local");
  await expect.poll(() => fx.copy.state().running, { timeout: 240_000, interval: 250 }).toBe(false);
  return fx.copy.view();
}
const moveFiles = () => ["one-home.json", "one-home-keep.json", "one-home-choice.json", "bot-moves.json"].filter((name) => existsSync(join(fx.root, name)));

let nova: { id: string; threadId: string };
let routineId = "", webhookId = "", callId = "", appEventId = "";
let stores: Record<string, string> = {};
let folder: Record<string, string> = {};
let chiefThere: string[] = [];
let starterThere: string[] = [];
const chiefs = async (side: Side) => ((await side("GET", "/api/bots")).body.bots as Array<{ id: string; chiefOfStaff?: boolean }>).filter((bot) => bot.chiefOfStaff).map((bot) => bot.id);
let says: Awaited<ReturnType<typeof homeSays>>;
let bound: ReturnType<typeof instances> = [];

it("the offer comes up with moves off, and \"Not now\" is still a no after the app is opened again", async () => {
  const { local } = fx;
  expect(fx.account.state.machine.moves, "the Admin does not let this account move").toBeUndefined();
  nova = (await local("POST", "/api/bots", { name: "Nova" })).body.bot;
  expect((await local("PATCH", `/api/bots/${nova.id}`, { soul: "You are Nova." })).status).toBe(200);
  await turn(local, nova, "Hello Nova.");

  await fx.copy.look();
  expect(fx.copy.view()).toEqual({ phase: "offer" });
  await fx.call("cloud-copy:decline", "local");
  expect(fx.copy.view()).toBeNull();

  await fx.relaunch({ kill: false });
  await fx.oneHome.kick();
  await fx.copy.look();
  expect(fx.copy.view(), "not asked again").toBeNull();
  expect(fx.copy.state()).toEqual({ available: true, running: false, last: null });
  expect(fx.oneHome.view(), "and no move started").toBeNull();
  expect(moveFiles()).toEqual([]);
  expect(((await fx.onCloud("GET", "/api/bots")).body.bots as Array<{ id: string }>).map((bot) => bot.id), "a no copies nothing").not.toContain(nova.id);
}, hostTimeout(300_000));

it("a copy carries the bots, chats and automations, switched off there, and this computer's sign-ins and automations stay byte for byte what they were", async () => {
  const { local, onCloud } = fx;
  expect((await local("PUT", `/api/bots/${nova.id}/memory/file`, { path: "memory/clients.md", text: "Acme pays on the 5th.\n" })).status).toBe(200);
  expect((await local("POST", "/api/logins", { site: "accounts.example.test", username: "alice", password: PASSWORD, bots: [nova.id] })).status).toBe(201);
  expect((await local("PATCH", "/api/config", { openrouter: { key: OPENROUTER_KEY } })).status).toBe(200);
  expect((await local("POST", "/api/mcp/servers", { name: "linear", type: "http", url: LINEAR_URL, oauth: { clientId: "omb-fixture-client", clientSecret: CLIENT_SECRET } })).status).toBe(201);
  expect((await local("PATCH", "/api/mcp/servers/linear", { enabled: true })).status).toBe(200);
  const signIns = join(dataDir("desktop"), "mcp-oauth.json");
  writeFileSync(signIns, JSON.stringify({ servers: { linear: { url: LINEAR_URL, state: "signed-in", clientId: "omb-fixture-client", tokenAuth: "client_secret_post",
    tokenEndpoint: "http://127.0.0.1:9/token", tokens: { access: ACCESS, refresh: REFRESH, expiresAt: Date.now() + 3_600_000 } } } }));

  const routine = (await local("POST", "/api/routines", { name: "Morning report", prompt: "Report.", botId: nova.id, schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  routineId = (routine.routine ?? routine).id;
  const quiet = (await local("POST", "/api/routines", { name: "Paused digest", prompt: "Digest.", botId: nova.id, schedule: { type: "daily", time: "11:00", weekdays: [1] }, durationMinutes: 15 })).body;
  expect((await local("PATCH", `/api/routines/${(quiet.routine ?? quiet).id}`, { enabled: false })).status).toBe(200);
  callId = (await local("POST", "/api/calendar-calls", { name: "Weekly sync", botIds: [nova.id], schedule: { type: "daily", time: "10:00", weekdays: [1] } })).body.call.id;
  webhookId = (await local("POST", "/api/webhooks", { name: "Orders", prompt: "File the order.", botId: nova.id })).body.webhook.id;
  broker.account(fx.desktopInstallation!.userId, "gmail");
  const trigger = await local("POST", "/api/app-triggers", { botId: nova.id, name: "Invoices", prompt: "File the invoice.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" });
  expect(trigger.status, JSON.stringify(trigger.body)).toBeLessThan(300);
  appEventId = trigger.body.trigger.id;
  await expect.poll(() => idle(local), { timeout: 30_000, interval: 100 }).toBe(true);

  mkdirSync(join(dataDir("desktop"), "workspaces", nova.id), { recursive: true });
  writeFileSync(join(dataDir("desktop"), "workspaces", nova.id, "notes.md"), "Notes from this computer.\n");
  writeFileSync(join(dataDir("desktop"), "workspaces", nova.id, "plan.md"), "Plan, first draft.\n");
  // The person talks to this computer's own MausBot too, so it is copied with the rest.
  const mausBot = ((await local("GET", "/api/bots")).body.bots as Array<{ id: string; threadId: string; defaultBot?: unknown }>).find((bot) => bot.defaultBot)!;
  await turn(local, mausBot, "Hello MausBot.");
  const preview = await fx.call<{ bots: number; chats: number; automations: number }>("cloud-copy:preview", "local");
  // Nova's five automations and the MausBot's own watch.
  expect(preview).toEqual({ bots: 2, chats: 2, automations: 6 });
  // This computer's Chief is a bot the person made Chief; My Cloud has its own.
  expect((await local("PATCH", `/api/bots/${nova.id}`, { chiefOfStaff: true })).status).toBe(200);
  expect(await chiefs(local)).toEqual([nova.id]);
  starterThere = await chiefs(onCloud);
  expect(starterThere, "My Cloud's Chief is the MausBot it made for itself").toHaveLength(1);
  await expect.poll(() => idle(local), { timeout: 30_000, interval: 100 }).toBe(true);
  stores = homeStores();
  expect(Object.keys(stores), "the stores this test watches exist").toEqual(expect.arrayContaining(["mcp-oauth.json"]));
  folder = homeFolder();
  expect(Object.keys(folder), "the whole data folder is watched").toEqual(expect.arrayContaining(["config.json", "bots.json", "mcp-oauth.json", "routines.json", "webhooks.json", "app-triggers.json"]));
  says = await homeSays();
  bound = instances();
  expect(says.linear).toBe("signed-in");
  expect(bound.filter((entry) => !entry.off)).toHaveLength(1);
  const sessionsBefore = fx.sessions.length;

  const done = await copyNow();
  expect(done, fx.logs()).toMatchObject({ phase: "done", left: [], signIns: ["linear"], theirs: [], filesKept: 0 });
  const wereOn = (done as { wereOn: string[] }).wereOn;
  expect(wereOn).toEqual(expect.arrayContaining(["Morning report", "Orders", "Invoices"]));
  expect(wereOn, "one that is off here is not named").not.toContain("Paused digest");
  expect(new Set(fx.sessions.slice(sessionsBefore).map((session) => session.label)), "one kind of session, never the move's").toEqual(new Set(["Copy to My Cloud"]));

  // This computer: its files, what its pages say, and what it collects from connected apps, all as before.
  expect(homeStores()).toEqual(stores);
  expect(homeFolder(), "nothing in this computer's data folder changed").toEqual(folder);
  expect(readFileSync(signIns, "utf8")).toContain(REFRESH);
  expect(await homeSays()).toEqual(says);
  expect(instances(), "this computer still collects its app event, and My Cloud asks for none").toEqual(bound);
  expect(moveFiles(), "nothing of a move is written").toEqual([]);
  expect(fx.oneHome.view()).toBeNull();
  expect(fx.oneHome.away()).toBe(false);
  expect(fx.spies).toMatchObject({ lent: [], phoneStops: 0, relaunches: 0, opened: [] });

  // My Cloud: the bot with its chat and memory, every automation under its own id and switched off, no sign-in.
  const there = (await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string; name: string }>;
  expect(there.filter((bot) => bot.name === "Nova").map((bot) => bot.id)).toEqual([nova.id]);
  // Nothing was ever done on My Cloud, so this computer's own MausBot is its Chief now; this computer's Chief (Nova) is not.
  chiefThere = await chiefs(onCloud);
  expect(chiefThere, "whoever is Chief on this computer, the Chief there is the MausBot").toEqual([mausBot.id]);
  expect((await messages(onCloud, nova.threadId)).map((row) => row.id)).toEqual((await messages(local, nova.threadId)).map((row) => row.id));
  expect((await onCloud("GET", `/api/bots/${nova.id}/memory/file?path=${encodeURIComponent("memory/clients.md")}`)).body.text).toContain("Acme pays on the 5th.");
  const routinesThere = (await onCloud("GET", "/api/routines")).body.routines as Array<{ id: string; enabled: boolean; nextRunAt: number | null }>;
  expect(routinesThere.find((entry) => entry.id === routineId)).toMatchObject({ enabled: false, nextRunAt: null });
  expect(routinesThere.every((entry) => entry.enabled === false)).toBe(true);
  expect(((await onCloud("GET", "/api/webhooks")).body.webhooks as Array<{ id: string; enabled: boolean }>).find((hook) => hook.id === webhookId)).toMatchObject({ enabled: false });
  expect(((await onCloud("GET", "/api/calendar-calls")).body.calls as Array<{ id: string; nextRunAt: number | null }>).find((call) => call.id === callId)).toMatchObject({ nextRunAt: null });
  expect(((await onCloud("GET", "/api/app-triggers")).body.triggers as Array<{ id: string; enabled: boolean }>).find((entry) => entry.id === appEventId)).toMatchObject({ enabled: false });
  expect(readFileSync(join(dataDir("cloud"), "workspaces", nova.id, "plan.md"), "utf8")).toBe("Plan, first draft.\n");

  // My Cloud knows where the bot was copied from.
  const here = (await local("GET", "/api/cloud-connections")).body.computer as { environmentId: string; label: string };
  const copied = (await onCloud("GET", "/api/cloud-send/copied")).body.bots as Record<string, Array<{ environmentId: string; label: string; first: number; at: number }>>;
  expect(copied[nova.id]).toEqual([{ environmentId: here.environmentId, label: here.label, first: expect.any(Number), at: expect.any(Number) }]);
  expect(JSON.parse(readFileSync(join(dataDir("cloud"), "cloud-copied.json"), "utf8")).bots[nova.id]).toHaveLength(1);
  const linearThere = ((await onCloud("GET", "/api/mcp/servers")).body.servers as Array<{ name: string; auth?: string }>).find((server) => server.name === "linear");
  expect(linearThere, "the server itself is copied").toBeDefined();
  expect(linearThere!.auth).not.toBe("signed-in");
  expect(existsSync(join(dataDir("cloud"), "mcp-oauth.json")) ? readFileSync(join(dataDir("cloud"), "mcp-oauth.json"), "utf8") : "").not.toContain(REFRESH);
  for (const where of [...fx.answers, fx.logs()]) for (const value of [PASSWORD, OPENROUTER_KEY, CLIENT_SECRET, ACCESS, REFRESH]) expect(where).not.toContain(value);
}, hostTimeout(600_000));

it("a copy run again adds nothing and switches nothing: what the person turned on on My Cloud stays on with no backlog, and no bot is there twice", async () => {
  const { onCloud } = fx;
  const before0 = Date.now();
  expect((await onCloud("PATCH", `/api/routines/${routineId}`, { enabled: true })).status).toBe(200);
  const routineThere = async () => ((await onCloud("GET", "/api/routines")).body as { routines: Array<{ id: string; enabled: boolean; nextRunAt: number | null }>; runs: Array<{ routineId: string; status: string }> });
  const turnedOn = await routineThere();
  expect(turnedOn.routines.find((entry) => entry.id === routineId)!.nextRunAt, "its next run is the next one from now, never one it missed").toBeGreaterThan(before0);
  expect(turnedOn.runs.filter((run) => run.routineId === routineId), "and nothing ran or was marked missed for the time before").toEqual([]);
  const manifest = async () => (await onCloud("GET", "/api/cloud-send/manifest")).body;
  const before = await manifest();
  const botsBefore = ((await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string }>).map((bot) => bot.id).sort();

  const done = await copyNow();
  expect(done, fx.logs()).toMatchObject({ phase: "done", left: [], theirs: [], filesKept: 0 });
  expect((done as { wereOn: string[] }).wereOn, "on on both sides now, so not left to do").not.toContain("Morning report");
  expect((done as { wereOn: string[] }).wereOn).toEqual(expect.arrayContaining(["Orders", "Invoices"]));
  expect(await manifest()).toEqual(before);
  expect(((await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string }>).map((bot) => bot.id).sort()).toEqual(botsBefore);
  expect((await routineThere()).routines.find((entry) => entry.id === routineId)).toMatchObject({ enabled: true, nextRunAt: turnedOn.routines.find((entry) => entry.id === routineId)!.nextRunAt });
  expect(homeStores()).toEqual(stores);
  expect(homeFolder()).toEqual(folder);
  expect(await homeSays()).toEqual(says);
  expect(moveFiles()).toEqual([]);
  expect(await chiefs(onCloud)).toEqual(chiefThere);

  await fx.call("cloud-copy:seen", "local");
  expect(fx.copy.view(), "its line closed").toBeNull();
  expect(fx.copy.state().last).toMatchObject({ ok: true });
}, hostTimeout(600_000));

it("a copy never writes over what changed on My Cloud: a bot, a key, an app and a file that differ there stay, and are named", async () => {
  const { local, onCloud } = fx;
  const cloudKey = `sk-or-v1-fake-cloud-${hex(8)}`;
  // Changed on My Cloud since the copy.
  expect((await onCloud("PATCH", `/api/bots/${nova.id}`, { soul: "You are Nova, on My Cloud." })).status).toBe(200);
  expect((await onCloud("PATCH", "/api/config", { openrouter: { key: cloudKey } })).status).toBe(200);
  expect((await onCloud("PATCH", "/api/mcp/servers/linear", { enabled: false })).status).toBe(200);
  writeFileSync(join(dataDir("cloud"), "workspaces", nova.id, "notes.md"), "Notes My Cloud wrote.\n");
  // Changed on this computer since the copy.
  expect((await local("PATCH", `/api/bots/${nova.id}`, { soul: "You are Nova, on this computer." })).status).toBe(200);
  writeFileSync(join(dataDir("desktop"), "workspaces", nova.id, "notes.md"), "Notes this computer wrote later.\n");
  writeFileSync(join(dataDir("desktop"), "workspaces", nova.id, "plan.md"), "Plan, second draft.\n");
  await turn(local, nova, "One more thing.");
  await turn(onCloud, nova, "From My Cloud: a note.");
  const rowsThere = (await messages(onCloud, nova.threadId)).map((row) => row.id);

  const done = await copyNow() as { phase: string; theirs: string[]; filesKept: number; left: unknown[] };
  expect(done, fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(done.theirs).toEqual(expect.arrayContaining(["Nova", "openrouter"]));
  expect(((await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string; soul?: string }>).find((bot) => bot.id === nova.id)!.soul).toBe("You are Nova, on My Cloud.");
  expect(((await onCloud("GET", "/api/mcp/servers")).body.servers as Array<{ name: string; enabled: boolean }>).find((server) => server.name === "linear")!.enabled, "switched off there, it stays off").toBe(false);
  const filesThere = join(dataDir("cloud"), "workspaces", nova.id);
  expect(readFileSync(join(filesThere, "notes.md"), "utf8")).toBe("Notes My Cloud wrote.\n");
  expect(readdirSync(filesThere).filter((name) => /^notes \(.+\)\.md$/u.test(name)).map((name) => readFileSync(join(filesThere, name), "utf8")), "this computer's version goes beside it").toEqual(["Notes this computer wrote later.\n"]);
  expect(done.filesKept).toBe(1);
  expect(readFileSync(join(filesThere, "plan.md"), "utf8"), "a file changed only here is updated").toBe("Plan, second draft.\n");
  // Chats only grow: My Cloud keeps its own rows and gets this computer's new ones.
  const after = (await messages(onCloud, nova.threadId)).map((row) => row.id);
  for (const id of rowsThere) expect(after).toContain(id);
  for (const row of await messages(local, nova.threadId)) expect(after).toContain(row.id);
  // The key My Cloud holds is still its own: this computer's was not written over it.
  for (const where of [...fx.answers, fx.logs()]) for (const value of [cloudKey, OPENROUTER_KEY]) expect(where).not.toContain(value);
  expect(readFileSync(join(dataDir("cloud"), "config.json"), "utf8")).not.toContain(OPENROUTER_KEY);

  // Changed on this computer once more: the next copy still leaves My Cloud's, and says so again.
  expect((await local("PATCH", `/api/bots/${nova.id}`, { soul: "You are Nova, edited here a second time." })).status).toBe(200);
  const again = await copyNow() as { phase: string; theirs: string[]; left: unknown[] };
  expect(again, fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(again.theirs, "named every time, until both sides hold the same").toEqual(expect.arrayContaining(["Nova", "openrouter"]));
  expect(((await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string; soul?: string }>).find((bot) => bot.id === nova.id)!.soul).toBe("You are Nova, on My Cloud.");
  expect(readFileSync(join(dataDir("cloud"), "config.json"), "utf8")).not.toContain(OPENROUTER_KEY);
  expect(await chiefs(onCloud)).toEqual(chiefThere);

  // The same on both sides again, nothing is left to name; from then on a change only here goes.
  expect((await onCloud("PATCH", `/api/bots/${nova.id}`, { soul: "You are Nova, edited here a second time." })).status).toBe(200);
  expect((await copyNow() as { theirs: string[] }).theirs).not.toContain("Nova");
  expect((await local("PATCH", `/api/bots/${nova.id}`, { soul: "You are Nova, the same again." })).status).toBe(200);
  expect((await copyNow() as { theirs: string[] }).theirs).not.toContain("Nova");
  expect(((await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string; soul?: string }>).find((bot) => bot.id === nova.id)!.soul).toBe("You are Nova, the same again.");
}, hostTimeout(600_000));

it("on a My Cloud where nothing was ever done, this computer's own MausBot arrived as the one MausBot and the Chief; a Chief chosen there after stays", async () => {
  const { local, onCloud } = fx;
  type Listed = { id: string; threadId: string; name: string; defaultBot?: unknown; hidden?: boolean; chiefOfStaff?: boolean; soul?: string };
  const listed = async (side: Side) => (await side("GET", "/api/bots")).body.bots as Listed[];
  const mine = (await listed(local)).find((bot) => bot.defaultBot)!;
  expect(starterThere).not.toContain(mine.id);
  expect(chiefThere).toEqual([mine.id]);
  const there = await listed(onCloud);
  expect(there.filter((bot) => bot.defaultBot).map((bot) => bot.id)).toEqual([mine.id]);
  expect(there.filter((bot) => !bot.hidden && bot.name === mine.name).map((bot) => bot.id), "one MausBot, not two").toEqual([mine.id]);
  expect((await messages(onCloud, mine.threadId)).map((row) => row.id)).toEqual((await messages(local, mine.threadId)).map((row) => row.id));
  expect(await chiefs(local), "and nothing changed on this computer").toEqual([nova.id]);

  // The person makes another bot the Chief on My Cloud: later copies leave that alone.
  expect((await onCloud("PATCH", `/api/bots/${nova.id}`, { chiefOfStaff: true })).status).toBe(200);
  expect((await local("PATCH", `/api/bots/${mine.id}`, { soul: "Answer briefly." })).status).toBe(200);
  expect(await copyNow(), fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(await chiefs(onCloud)).toEqual([nova.id]);
  expect((await listed(onCloud)).find((bot) => bot.id === mine.id)).toMatchObject({ soul: "Answer briefly." });
}, hostTimeout(600_000));

it("a bot nobody wrote to that owns a routine arrives with its routine, is never taken for removed on My Cloud, and the offer's count is what goes", async () => {
  const { local, onCloud } = fx;
  const sendState = () => Object.values(JSON.parse(readFileSync(join(fx.root, "cloud-send.json"), "utf8")).clouds as Record<string, { off: Record<string, string>; sent: Record<string, unknown> }>)[0]!;
  const quiet = (await local("POST", "/api/bots", { name: "Quiet" })).body.bot as { id: string; threadId: string };
  const made = (await local("POST", "/api/routines", { name: "Quiet report", prompt: "Report.", botId: quiet.id, schedule: { type: "daily", time: "09:00", weekdays: [1] }, durationMinutes: 15 })).body;
  const routineOfQuiet = (made.routine ?? made).id as string;
  await expect.poll(() => idle(local), { timeout: 30_000, interval: 100 }).toBe(true);
  // Everything else was copied before: only this bot, its greeting and its routine would go now.
  expect(await fx.call("cloud-copy:preview", "local")).toEqual({ bots: 1, chats: 1, automations: 1 });

  expect(await copyNow(), fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(((await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string }>).map((bot) => bot.id)).toContain(quiet.id);
  const there = (await onCloud("GET", "/api/routines")).body.routines as Array<{ id: string; enabled: boolean; botId: string }>;
  expect(there.find((routine) => routine.id === routineOfQuiet), "the routine arrived with its bot").toMatchObject({ botId: quiet.id, enabled: false });
  expect((await messages(onCloud, quiet.threadId)).length).toBe(1);
  expect(sendState().off, "nothing My Cloud holds is marked removed there").toEqual({});
  expect(((await onCloud("GET", "/api/cloud-send?move=1")).body.items as Array<{ key: string }>).map((item) => item.key), "My Cloud lists the bot the copy brought").toEqual(expect.arrayContaining([`bot:${quiet.id}`, `routine:${routineOfQuiet}`]));
  expect(await fx.call("cloud-copy:preview", "local"), "nothing is left to bring").toEqual({ bots: 0, chats: 0, automations: 0 });

  // A later move's check, asked of the same two servers, finds nothing of this bot missing.
  const report = await fx.check();
  expect(report.gaps.items.filter((gap: { key: string }) => gap.key.includes(quiet.id) || gap.key.includes(routineOfQuiet))).toEqual([]);
  // Were the bot marked removed there while My Cloud holds it (as a copy of an earlier build left it) and its routine gone,
  // the next copy takes the mark back and the check names the routine, where it used to pass with nothing to say.
  expect((await onCloud("DELETE", `/api/routines/${routineOfQuiet}`)).status).toBeLessThan(300);
  const file = join(fx.root, "cloud-send.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  const cloudState = Object.values(kept.clouds as Record<string, { off: Record<string, string>; sent: Record<string, unknown>; proof: Record<string, unknown> }>)[0]!;
  cloudState.off[`bot:${quiet.id}`] = "removed";
  for (const key of [`bot:${quiet.id}`, `routine:${routineOfQuiet}`]) { delete cloudState.sent[key]; delete cloudState.proof[key]; }
  writeFileSync(file, JSON.stringify(kept));
  await fx.relaunch({ kill: false });
  expect(await copyNow(), fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(sendState().off).toEqual({});
  expect(((await onCloud("GET", "/api/routines")).body.routines as Array<{ id: string }>).map((routine) => routine.id), "and the routine is brought").toContain(routineOfQuiet);
}, hostTimeout(600_000));

it("a computer with a move's journal is not offered the copy and cannot start one", async () => {
  writeFileSync(fx.journalFile, JSON.stringify({ v: 1, phase: "back", cloud: { origin: fx.cloudBase, account: "acct-fixture" }, endedAt: Date.now() }));
  try {
    expect(fx.copy.state().available).toBe(false);
    expect(() => fx.call("cloud-copy:start", "local")).toThrow("This computer's bots can't be copied to My Cloud right now.");
    expect(fx.copy.state().running).toBe(false);
  } finally { rmSync(fx.journalFile, { force: true }); }
  expect(fx.copy.state().available).toBe(true);
});

it("a move that stopped before its switch holds the copy and says so; once its journal is gone, a copy still leaves what My Cloud changed and names it", async () => {
  const { local, onCloud } = fx;
  const soulThere = async () => ((await onCloud("GET", "/api/bots")).body.bots as Array<{ id: string; soul?: string }>).find((bot) => bot.id === nova.id)?.soul;
  // Changed on both sides, then a pass of a move the Admin pauses: the move keeps My Cloud's, as it always did.
  expect((await local("PATCH", `/api/bots/${nova.id}`, { soul: "Nova, as this computer has it." })).status).toBe(200);
  expect((await onCloud("PATCH", `/api/bots/${nova.id}`, { soul: "Nova, as My Cloud has it." })).status).toBe(200);
  const journal = { v: 1, phase: "copy", paused: true, startedAt: Date.now() - 1_000, cloud: { origin: fx.cloudBase, account: "acct-fixture" } };
  writeFileSync(fx.journalFile, JSON.stringify(journal));
  try {
    expect(fx.copy.state(), "paused before any pass, the computer never moved").toMatchObject({ available: true });
    expect((await fx.move()).result.failed, fx.logs()).toEqual([]);
    expect(await soulThere()).toBe("Nova, as My Cloud has it.");
    expect(fx.copy.state(), "the move sent: the copy waits, and Settings is told why").toMatchObject({ available: false, held: true });
    expect(() => fx.call("cloud-copy:start", "local")).toThrow("This computer's bots can't be copied to My Cloud right now.");
    // The way out the sentence names: "Keep this computer's bots on this computer", turned on as the page turns it on.
    expect(await fx.call<{ shown: boolean }>("one-home:keep", "local")).toMatchObject({ shown: true, on: false });
    await fx.call("one-home:keep-set", "local", true);
    await fx.oneHome.kick();
    await expect.poll(() => JSON.parse(readFileSync(fx.journalFile, "utf8")), { timeout: 30_000, interval: 100 }).toBeNull();
  } finally { rmSync(fx.journalFile, { force: true }); }
  expect(await fx.call<{ on: boolean }>("one-home:keep", "local")).toMatchObject({ on: true });
  expect(fx.copy.state(), "with the switch on and the move's journal gone, the button works").toMatchObject({ available: true });
  expect(fx.copy.state().held).toBeUndefined();
  expect(moveFiles().filter((name) => name !== "one-home-keep.json" && name !== "one-home.json"), "nothing else of a move is left").toEqual([]);
  expect((await local("PATCH", `/api/bots/${nova.id}`, { soul: "Nova, changed here again." })).status).toBe(200);
  const done = await copyNow();
  expect(done, fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect((done as { theirs: string[] }).theirs, "left as it is there, and named").toContain("Nova");
  expect(await soulThere(), "My Cloud's own change is not written over").toBe("Nova, as My Cloud has it.");
}, hostTimeout(600_000));
