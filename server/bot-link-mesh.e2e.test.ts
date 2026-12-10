// Three places of one person, end to end: this computer's server as the desktop app starts it, a server of theirs (a
// real `openmausbot serve`), and a stand-in for My Cloud (the real server booted as a Cloud home, signed in as the Admin
// signs a pairing; nothing of MausBot's own is asked). Main's own wiring (electron/bot-link-main.mjs with
// own-server-links.mjs and server-cloud-links.mjs) links this computer to the server, then has the server link My
// Cloud itself with a one-time pairing. With this computer gone, the server's bots and My Cloud's hand each other work,
// and each side confines what the other sends. Disposable homes; only each engine's planning is scripted.
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { placeKey } from "../electron/bot-link-address.mjs";
import { createBotLinkMain } from "../electron/bot-link-main.mjs";
import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { launchOwnHomeFixture, type OwnHomeFixture } from "../scripts/testing/own-home-fixture.ts";
import { cloudPairingSignature } from "./cloud-home.ts";
import { COMMANDS_PATH, DIAL_PATH, PAIR_PATH, peerKey } from "./bot-link/protocol.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

const IDENTITY = "/.well-known/openmausbot/environment";
const HOST = "omb-t-0123456789ab.fly.dev";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: () => Promise<boolean> | boolean, label: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await sleep(150);
  }
}
const evidence = (planPath: string): any[] => (existsSync(`${planPath}.evidence.jsonl`) ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

/** A stand-in for My Cloud: the real server as a Cloud home, with its owner's app signed in as the Admin pairs it. */
async function bootCloud() {
  const secret = randomBytes(32).toString("base64url");
  const dataDir = mkdtempSync(join(tmpdir(), "omb-mesh-cloud-"));
  const planPath = join(dataDir, "room-plan.json");
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ features: { smartSetupChoices: false }, instances: {
    claude: { driver: "claudeAgent", displayName: "Fixture", config: { cli: join(import.meta.dirname, "testing", "fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_ROOM_PLAN: planPath } },
  } }));
  // The memory gate's seam: this machine's memory is host-memory.json's, so a turn never waits for room on a busy runner.
  writeFileSync(join(dataDir, "host-memory.json"), JSON.stringify({ totalBytes: 64 * 1024 ** 3, availableBytes: 60 * 1024 ** 3, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 }));
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  // The bot box (on by default on a Linux Cloud home) is not what this is about, and its sandbox has rules for /tmp.
  const env = { ...verificationServerEnvironment({ FAKE_CLAUDE_VERSION: "2.1.284" }, dataDir, port), OMB_TEST_MEMORY_GATE: "1", OMB_BOT_BOX: "0",
    OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", OMB_CLOUD_ADMIN_URL: "https://cloud.example.test", OMB_CLOUD_BOOTSTRAP_SECRET: secret, OMB_PUBLIC_URL: `https://${HOST}` };
  let log = "";
  const child: ChildProcess = spawn(process.execPath, verificationServerArgs(env), { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk) => { log += chunk; });
  child.stderr?.on("data", (chunk) => { log += chunk; });
  await until(async () => { if (child.exitCode !== null) throw new Error(`the Cloud stand-in exited:\n${log}`); try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }, "the Cloud stand-in starts", hostTimeout(30_000));
  const edge = { host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
  const body = JSON.stringify({ label: "OpenMausBot app (Cloud)", ttlSeconds: 300 });
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const granted = await (await fetch(`${base}/api/cloud/pairing`, { method: "POST", headers: { ...edge, "content-type": "application/json", "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
    "x-omb-cloud-signature": `v1=${cloudPairingSignature(secret, timestamp, nonce, body)}` }, body })).json() as { code: string };
  const owner = ((await (await fetch(`${base}/api/auth/pair`, { method: "POST", headers: { ...edge, "content-type": "application/json", origin: `https://${HOST}` }, body: JSON.stringify({ code: granted.code }) })).json()) as { token: string }).token;
  const api = async (method: string, path: string, payload?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { ...edge, origin: `https://${HOST}`, authorization: `Bearer ${owner}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const plans: Record<string, { turns: unknown[] }> = {};
  return {
    base, dataDir, owner, api, logs: () => log,
    plan(botId: string, ...turns: unknown[]) { (plans[botId] ??= { turns: [] }).turns.push(...turns); writeFileSync(planPath, JSON.stringify(plans)); },
    providerTurns: () => evidence(planPath),
    close: async () => { await waitForExit(child, { signal: "SIGTERM" }); await removeTempDir(dataDir); },
  };
}

let fx: OwnHomeFixture | undefined, cloud: Awaited<ReturnType<typeof bootCloud>> | undefined, boxFixture: Awaited<ReturnType<typeof launchVerificationServer>> | undefined;
let box: { url: string; dataDir: string; owner: string; plans: Record<string, { turns: unknown[] }> };
/** The sign-in this computer's link holds at the server, read before this computer goes. */
let computersLink = "";

beforeAll(async () => {
  fx = await launchOwnHomeFixture();
  // The flags, on in this computer's own config, as its owner would set them; read when its server starts.
  const file = join(fx.desktopDataDir, "config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), features: { allPlaces: true, placesWorkTogether: true } }));
  await fx.relaunch({ kill: false });
  // The server: a real `openmausbot serve` whose Claude can run a turn without its shell, scripted.
  // It asks the Cloud stand-in over plain http on this machine, which only this test switch allows.
  boxFixture = await launchVerificationServer({ FAKE_CLAUDE_VERSION: "2.1.284", OMB_TEST_LOOPBACK_CLOUD: "1" }, undefined, undefined, undefined, undefined, { scripted: true });
  const url = boxFixture.info.url;
  // `openmausbot pair` on that server, then the link opened in the owner's app: a session of the admin scope.
  const opened = await (await fetch(`${url}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify({ label: "My desktop" }) })).json() as { code: string };
  const owner = ((await (await fetch(`${url}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify({ code: opened.code, label: "OpenMausBot app" }) })).json()) as { token: string }).token;
  box = { url, dataDir: boxFixture.info.dataDir, owner, plans: {} };
  cloud = await bootCloud();
}, hostTimeout(180_000));
afterAll(async () => { await fx?.close(); await boxFixture?.close(); await cloud?.close(); });

const boxAs = async (method: string, path: string, payload?: unknown, bearer: string | null = box.owner) => {
  const response = await fetch(`${box.url}${path}`, { method, headers: { origin: box.url, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const boxPlan = (botId: string, ...turns: unknown[]) => { (box.plans[botId] ??= { turns: [] }).turns.push(...turns); writeFileSync(join(box.dataDir, "room-plan.json"), JSON.stringify(box.plans)); };
const boxTurns = () => evidence(join(box.dataDir, "room-plan.json"));
const omb = (...args: string[]) => runControlOmb([...args, "--url", box.url]) as Promise<any>;
/** Who the Cloud stand-in has linked, as its own record says. */
const cloudLinks = () => { try { const kept = JSON.parse(readFileSync(join(cloud!.dataDir, "bot-link.json"), "utf8")); return { ...kept.peers, ...kept.links } as Record<string, { kind?: string; place: { id: string } }>; } catch { return {}; } };

it("the server links My Cloud as main brokers it, and their bots hand each other work with this computer gone, each confined", async () => {
  const boxId = ((await (await fetch(`${box.url}${IDENTITY}`)).json()) as { environmentId: string }).environmentId;
  const cloudId = ((await (await fetch(`${cloud!.base}${IDENTITY}`)).json()) as { environmentId: string }).environmentId;
  const key = `s${placeKey(boxId)}`;
  const entry = { id: "box", kind: "remote", name: "Box", origin: box.url };
  /** Everything main sent, and what came back. */
  const traffic: Array<{ origin: string; method: string; path: string; signedIn: boolean; sent: string; answer: string }> = [];
  const windowFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const at = new URL(String(url)), signedIn = init.credentials !== "omit";
    // This window's own sign-in at each place goes to that place only.
    const bearer = !signedIn ? null : at.origin === box.url ? box.owner : at.origin === cloud!.base ? cloud!.owner : null;
    const response = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } });
    traffic.push({ origin: at.origin, method: init.method ?? "GET", path: at.pathname, signedIn, sent: typeof init.body === "string" ? init.body : "", answer: await response.clone().text() });
    return response;
  }) as typeof fetch;
  let kept: unknown = null;
  const main = createBotLinkMain({
    wanted: () => true, switchedOff: () => false, chosen: () => true,
    localRequest: (route, init = {}) => fetch(`${fx!.desktopBase}${route}`, { ...init, headers: { ...(init.headers as Record<string, string>), "x-openmausbot-desktop-owner": fx!.ownerCapability } }),
    fetch: windowFetch,
    cloud: () => ({ origin: cloud!.base, account: "acct-1", asleep: false, signedOut: false }),
    cloudName: () => "My Cloud",
    watchMs: 3_600_000,
    servers: {
      own: () => ({ places: () => [{ key, kind: "own-server", name: "Box", environmentId: boxId, state: "ready" }], place: (asked: string) => (asked === key ? { id: "box", origin: box.url, name: "Box", environmentId: boxId, state: "ready" } : null) }),
      environments: () => [entry], tunnels: () => null, lentAs: () => null,
      cloudLinks: { read: () => kept, write: (value) => { kept = value; } },
    },
  });
  const dialed = async () => (await boxAs("GET", DIAL_PATH)).body;
  try {
    await until(async () => { await main.look(); return (await dialed())?.on === true; }, "the server links My Cloud", hostTimeout(60_000));
  } finally { main.close(); }

  // What the server says of it: My Cloud, no sign-in.
  const state = await dialed();
  expect(state).toMatchObject({ on: true, origin: cloud!.base, account: "acct-1", place: { id: cloudId, name: "My Cloud" } });
  expect(JSON.stringify(state)).not.toContain("omb_sess_");
  // My Cloud recorded it as a server: work it sends runs confined there.
  expect(cloudLinks()[peerKey(boxId)]).toMatchObject({ kind: "server", place: { id: boxId, name: "Box" } });
  // The server was asked who it is with no sign-in before it was sent anything; it got a one-time pairing and nothing else.
  const toBox = traffic.filter((one) => one.origin === box.url);
  const firstSigned = toBox.findIndex((one) => one.signedIn);
  expect(toBox[firstSigned - 1]).toMatchObject({ path: IDENTITY, signedIn: false });
  const minted = traffic.find((one) => one.origin === cloud!.base && one.path === PAIR_PATH && one.sent.includes("\"invite\":true"));
  const invite = JSON.parse(minted!.answer).invite as string;
  expect(JSON.parse(minted!.sent)).toEqual({ computer: { id: boxId, name: "Box" }, name: "My Cloud", kind: "server", invite: true });
  const dialing = toBox.filter((one) => one.path === DIAL_PATH && one.method === "PUT").map((one) => JSON.parse(one.sent));
  expect(dialing).toEqual([{ on: true, origin: cloud!.base, invite, name: "Box", cloud: { id: cloudId, name: "My Cloud" }, account: "acct-1" }]);
  for (const one of toBox) expect(one.sent.includes(cloud!.owner)).toBe(false);
  // Main never saw the link's own sign-in the server got: the server's answers carry none.
  for (const one of toBox.filter((each) => each.path === DIAL_PATH)) expect(one.answer).not.toContain("omb_sess_");
  // The one-time pairing is spent.
  expect((await fetch(`${cloud!.base}${PAIR_PATH}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${invite}` }, body: JSON.stringify({ computer: { id: boxId, name: "Box" }, name: "My Cloud", kind: "server" }) })).status).toBe(401);
  expect(kept).toMatchObject({ v: 1, servers: { [boxId]: { cloud: cloud!.base, account: "acct-1" } } });

  // This computer is gone (the laptop is closed): nothing between the server and My Cloud goes through it.
  const desk = JSON.parse(readFileSync(join(fx!.desktopDataDir, "bot-link.json"), "utf8")) as { links?: Record<string, { origin?: string; token?: string }> };
  computersLink = Object.values(desk.links ?? {}).find((one) => one.origin === box.url)?.token ?? "";
  await fx!.close();
  fx = undefined;
  await until(async () => (await dialed()).online === true, "the server and My Cloud are connected");

  const atlas = (await omb("new-bot", "--name", "Atlas")).bot;
  const nova = (await cloud!.api("POST", "/api/bots", { name: "Nova", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot;
  expect(nova?.id).toBeTruthy();
  await until(async () => ((await boxAs("GET", "/api/bot-link/bots", undefined, null)).body?.bots ?? []).some((bot: { name: string }) => bot.name === "Nova"), "the server hears Nova");

  // My Cloud's bot hands the server's bot work: it runs there confined, and the result comes back.
  boxPlan(atlas.id, { reply: "Atlas counted 42 orders." });
  cloud!.plan(nova.id, { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: ["Atlas"], request_key: "count", message: "Count this week's orders." } }], reply: "Asked Atlas." }, { reply: "Atlas says 42." });
  expect((await cloud!.api("POST", `/api/bots/${nova.id}/messages`, { text: "Ask Atlas for this week's order count." })).status).toBe(202);
  await until(() => boxTurns().some((turn) => turn.botId === atlas.id), "Atlas works for Nova", hostTimeout(60_000));
  expect(boxTurns().find((turn) => turn.botId === atlas.id)).toMatchObject({ restricted: true });
  await until(() => cloud!.providerTurns().filter((turn) => turn.botId === nova.id).length >= 2, "Nova has Atlas's answer", hostTimeout(60_000));

  // The server's bot hands My Cloud's bot work: confined there too, by default.
  cloud!.plan(nova.id, { reply: "Nova drafted the note." });
  boxPlan(atlas.id, { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: ["Nova"], request_key: "note", message: "Draft the weekly note." } }], reply: "Asked Nova." }, { reply: "Nova drafted it." });
  await omb("send", "--bot", atlas.id, "--task", atlas.activeTaskId, "--text", "Ask Nova to draft the weekly note.");
  await until(() => cloud!.providerTurns().filter((turn) => turn.botId === nova.id).length >= 3, "Nova works for Atlas", hostTimeout(60_000));
  expect(cloud!.providerTurns().filter((turn) => turn.botId === nova.id).at(-1)).toMatchObject({ restricted: true });
  expect((await omb("wait", "--bot", atlas.id, "--task", atlas.activeTaskId, "--timeout", "60")).status).toBe("settled");

  // A secret in what the server's bot answers never reaches My Cloud's bot (what masks it is tested in
  // server/bot-link/link-crossing.test.ts, with the rest of what such a server keeps back).
  const novaTurns = () => cloud!.providerTurns().filter((turn) => turn.botId === nova.id);
  const secret = "AKIAIOSFODNN7MESHTST";
  boxPlan(atlas.id, { reply: `The bucket key is ${secret}.` });
  cloud!.plan(nova.id, { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: ["Atlas"], request_key: "bucket", message: "Which key opens the bucket?" } }], reply: "Asked Atlas." }, { reply: "Got it." });
  expect((await cloud!.api("POST", `/api/bots/${nova.id}/messages`, { text: "Ask Atlas which key opens the bucket.", threadId: nova.threadId })).status).toBe(202);
  await until(() => novaTurns().length >= 5, "Nova has the bucket answer", hostTimeout(60_000));
  const answered = JSON.stringify(novaTurns().at(-1));
  expect(answered).toContain("The bucket key is");
  expect(answered).not.toContain(secret);

  // Once the owner lets My Cloud run commands on the server (Settings, over their own sign-in there), its work runs there
  // at the bot's own level; turned off again, confined again.
  const atlasTurns = () => boxTurns().filter((turn) => turn.botId === atlas.id);
  const askAtlas = async (key: string) => {
    const before = atlasTurns().length, novaBefore = novaTurns().length;
    boxPlan(atlas.id, { reply: "Atlas did it." });
    cloud!.plan(nova.id, { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: ["Atlas"], request_key: key, message: "Count again." } }], reply: "Asked Atlas." }, { reply: "Done." });
    expect((await cloud!.api("POST", `/api/bots/${nova.id}/messages`, { text: "Ask Atlas to count again.", threadId: nova.threadId })).status).toBe(202);
    await until(() => atlasTurns().length > before, `Atlas works for Nova (${key})`, hostTimeout(60_000));
    // Nova has Atlas's answer before anything else is asked of it.
    await until(() => novaTurns().length >= novaBefore + 2, `Nova has Atlas's answer (${key})`, hostTimeout(60_000));
    return atlasTurns().at(-1)!;
  };
  const allow = (on: boolean) => boxAs("PUT", COMMANDS_PATH, { peer: peerKey(cloudId), on });
  expect((await allow(true)).body.places).toEqual([{ key: peerKey(cloudId), kind: "cloud", id: cloudId, name: "My Cloud", on: true }]);
  expect((await askAtlas("granted")).restricted).not.toBe(true);
  expect((await allow(false)).status).toBe(200);
  expect(await askAtlas("ungranted")).toMatchObject({ restricted: true });
}, hostTimeout(300_000));

it("refuses every sign-in at the server's dial and commands routes but its owner's own, and the owner too once someone else can sign in", async () => {
  const off = { on: false };
  const cloudId = ((await (await fetch(`${cloud!.base}${IDENTITY}`)).json()) as { environmentId: string }).environmentId;
  const allow = { peer: peerKey(cloudId), on: true };
  /** Neither route moves for this sign-in: nothing is let run commands on the server. */
  const refusedBoth = async (bearer: string | null | undefined, label: string) => {
    expect((await boxAs("PUT", DIAL_PATH, off, bearer)).status, `dial: ${label}`).toBe(403);
    expect([401, 403], `commands: ${label}`).toContain((await boxAs("PUT", COMMANDS_PATH, allow, bearer)).status);
    expect([401, 403], `commands read: ${label}`).toContain((await boxAs("GET", COMMANDS_PATH, undefined, bearer)).status);
  };
  // A program on the server (an SSH tunnel's caller is one), with no sign-in or a key that is not one.
  await refusedBoth(null, "no sign-in");
  const writer = (await omb("new-bot", "--name", "Writer")).bot;
  const apiKey = (await boxAs("POST", `/api/bots/${writer.id}/bot-api`, { enabled: true })).body?.key as string;
  expect(apiKey).toBeTruthy();
  expect([401, 403]).toContain((await boxAs("PUT", DIAL_PATH, off, apiKey)).status);
  expect([401, 403]).toContain((await boxAs("PUT", COMMANDS_PATH, allow, apiKey)).status);
  // A script's token.
  const scripted = await (await fetch(`${box.url}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json", origin: box.url }, body: JSON.stringify({ label: "CI", tokenTtlMs: 60 * 60_000 }) })).json() as { code: string };
  const script = ((await (await fetch(`${box.url}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json", origin: box.url }, body: JSON.stringify({ code: scripted.code, label: "CI" }) })).json()) as { token: string }).token;
  await refusedBoth(script, "a script's token");
  // A sign-in opened with a share link, even one made for the owner's own other computer.
  const shareOwn = await boxAs("POST", "/api/share/link", { address: "https://box.example", audience: "own" });
  expect(shareOwn.status, JSON.stringify(shareOwn.body)).toBe(200);
  const own = ((await (await fetch(`${box.url}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json", origin: box.url }, body: JSON.stringify({ code: shareOwn.body.code, label: "My other laptop" }) })).json()) as { token: string }).token;
  await refusedBoth(own, "a share link for the owner's own computer");
  expect((await boxAs("GET", DIAL_PATH, undefined, own)).status).toBe(403);
  // This computer's link's own sign-in there: good for the link's routes only.
  expect(computersLink).toMatch(/^omb_sess_/u);
  await refusedBoth(computersLink, "this computer's link");
  // The owner's own: it reads, and My Cloud may run commands on the server only once the owner says so.
  expect((await boxAs("GET", DIAL_PATH)).body).toMatchObject({ on: true });
  expect((await boxAs("GET", COMMANDS_PATH)).body).toEqual({ places: [{ key: peerKey(cloudId), kind: "cloud", id: cloudId, name: "My Cloud", on: false }] });
  expect((await boxAs("PUT", COMMANDS_PATH, { ...allow, on: false })).body.places[0].on).toBe(false);
  // A link made for someone else, opened: the server is no longer one person's own, and not even its owner links it.
  const made = await boxAs("POST", "/api/share/link", { address: "https://box.example", audience: "guest" });
  const guest = ((await (await fetch(`${box.url}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json", origin: box.url }, body: JSON.stringify({ code: made.body.code, label: "A friend's laptop" }) })).json()) as { token: string }).token;
  await refusedBoth(guest, "a guest's");
  await refusedBoth(undefined, "the owner's own, while a guest can sign in");
  expect((await boxAs("GET", DIAL_PATH)).status).toBe(403);
}, hostTimeout(120_000));
