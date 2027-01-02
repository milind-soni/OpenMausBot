// A bot on a server of the person's own opened in place, end to end on three real servers
// (scripts/testing/own-home-fixture.ts): this computer's server, and two servers of the person's own with the fake
// engine. Main's own wiring sits between them as the app has it: own-places.mjs lists the servers over the window's
// sign-ins, place-chat-main.mjs mints each one's session, and this computer's server is told over its private port.
// The page's side speaks only `s<8 hex>:` ids. Disposable homes; no network.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPlaceChatMain, PLACE_CHAT_LABEL } from "../../electron/place-chat-main.mjs";
import { createPlacesTogether, type PlacesTogether } from "../../electron/places-together.mjs";
import { launchOwnHomeFixture, type OwnHomeFixture, type OwnServer } from "../../scripts/testing/own-home-fixture.ts";
import { filesHolding } from "../testing/file-scan.ts";
import { hostTimeout } from "../testing/host-timeout.ts";

type Told = { type: string; place: string; origin?: string; token: string | null; name?: string };
type Listed = { id: string; threadId: string; name: string };
/** Each place is asked at most once a minute (electron/own-places.mjs). */
const PLACES_EVERY_MS = 60_000;
const codeOf = async (response: Response) => ((await response.json()) as { code?: string }).code;

let fx: OwnHomeFixture, mini: OwnServer, vps: OwnServer, together: PlacesTogether, chat: ReturnType<typeof createPlaceChatMain>;
let keyMini: string, keyVps: string, ada: Listed, bo: Listed;
/** The address the app saved the second server under: a stand-in for its DNS name, which can be pointed elsewhere. */
let front: Server, frontBase: string, frontTarget: string;
const frontSaw: Array<{ target: string; authorization: string | undefined }> = [];
const told: Told[] = [];
/** The window's sign-in at each saved address; one the person signed out of sends none. */
const signedOut = new Set<string>();
let clock = Date.now();
let places: Array<{ id: string; kind: "remote"; name: string; origin: string }> = [];

const windowFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  const own = init.headers as Record<string, string> | undefined;
  const server = [{ base: mini?.base, token: mini?.token }, { base: frontBase, token: vps?.token }].find((one) => one.base && String(url).startsWith(`${one.base}/`));
  const signIn = server && !signedOut.has(server.base!) && init.credentials !== "omit" && !own?.authorization ? { authorization: `Bearer ${server.token}` } : {};
  return fetch(url, { ...init, headers: { ...own, ...signIn } });
}) as typeof fetch;

const page = (path: string, init: RequestInit = {}) => fetch(`${fx.desktopBase}${path}`, { ...init, headers: { "x-openmausbot-desktop-owner": fx.ownerCapability, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
const settle = async () => { for (let turn = 0; turn < 6; turn += 1) { await together.ownPlaces()?.settled(); await new Promise((resolve) => setTimeout(resolve, 20)); } };
/** This computer's page looks at its places: each server is asked again, and every sign-out that follows is sent. */
const look = async () => {
  clock += PLACES_EVERY_MS;
  together.state("computer");
  await settle();
  await chat.reconcile();
  return together.state("computer");
};
const tokenOf = (key: string) => told.findLast((message) => message.type === "openmausbot:place-session" && message.place === key)?.token ?? null;
/** The page's read of a bot, once this computer's server has taken main's word over its port. */
async function read(id: string): Promise<Response> {
  let answer = await page(`/api/bots/${encodeURIComponent(id)}?messages=80`);
  for (let tries = 0; tries < 50 && answer.status === 404; tries += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); answer = await page(`/api/bots/${encodeURIComponent(id)}?messages=80`); }
  return answer;
}
/** The key stops being a place at this computer's server once main's word has crossed its port. */
async function refused(id: string): Promise<string | undefined> {
  let answer = await page(`/api/bots/${encodeURIComponent(id)}`);
  for (let tries = 0; tries < 50 && answer.status !== 404; tries += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); answer = await page(`/api/bots/${encodeURIComponent(id)}`); }
  expect(answer.status).toBe(404);
  return codeOf(answer);
}
const sessionsAt = async (server: OwnServer) => ((await server.as("GET", "/api/auth/sessions")).body.sessions as Array<{ id: string; label: string }>).filter((session) => session.label === PLACE_CHAT_LABEL);

beforeAll(async () => {
  fx = await launchOwnHomeFixture();
  mini = await fx.addServer("Mac mini");
  vps = await fx.addServer("VPS");
  for (const [server, name] of [[mini, "Ada"], [vps, "Bo"]] as const) expect((await server.as("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(201);
  frontTarget = vps.base;
  front = createServer((req, res) => {
    const target = new URL(frontTarget);
    frontSaw.push({ target: frontTarget, authorization: req.headers.authorization });
    const upstream = request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      res.flushHeaders();
      answer.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  frontBase = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
  places = [mini.place, { ...vps.place, origin: frontBase }];

  const prefFile = join(fx.root, "places-together.json");
  writeFileSync(prefFile, JSON.stringify({ v: 1, on: true }));
  const local = (route: string, init: RequestInit = {}) => fetch(`${fx.desktopBase}${route}`, { ...init, headers: { ...init.headers as Record<string, string>, "x-openmausbot-desktop-owner": fx.ownerCapability } });
  chat = createPlaceChatMain({
    cloud: () => ({ origin: null, account: null, asleep: false }), grant: async () => { throw new Error("no Cloud here"); }, wake: async () => {},
    server: () => ({ postMessage: (message: unknown) => { told.push(message as Told); fx.tellDesktop(message as object); } }),
    fetch: windowFetch,
    servers: { place: (key) => together.ownPlaces()?.place(key) ?? null, tunnel: () => null },
  });
  together = createPlacesTogether({
    pref: { read: () => JSON.parse(readFileSync(prefFile, "utf8")), write: (value: unknown) => writeFileSync(prefFile, JSON.stringify(value)) },
    cloud: () => ({ origin: null, account: null, asleep: false }), computer: () => "computer:/data", powerChecked: async () => false,
    local, cloudFetch: async () => { throw new Error("no Cloud here"); },
    shown: () => "computer", focused: () => true, openPlace: () => {}, send: () => {}, changed: () => {}, now: () => clock, startQuietMs: 0,
    inPlace: chat,
    own: { environments: () => places, tunnels: () => null, mine: () => null, home: () => null, seenFile: join(fx.root, "places-seen.json"), fetch: windowFetch },
  });
  for (let tries = 0; tries < 20 && (await look()).places?.filter((place) => place.state === "ready").length !== 3; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  const listed = together.state("computer").places!;
  expect(listed.map((place) => [place.kind, place.name, place.state])).toEqual([["this-computer", null, "ready"], ["own-server", "Mac mini", "ready"], ["own-server", "VPS", "ready"]]);
  [keyMini, keyVps] = [listed[1]!.key, listed[2]!.key];
  expect(keyMini).toMatch(/^s[0-9a-f]{8}$/);
  expect(keyVps).not.toBe(keyMini);
  ada = listed[1]!.bots.find((bot) => bot.name === "Ada")!;
  bo = listed[2]!.bots.find((bot) => bot.name === "Bo")!;
}, hostTimeout(180_000));

afterAll(async () => {
  together?.close();
  front?.closeAllConnections();
  await new Promise((resolve) => front ? front.close(resolve) : resolve(null));
  await fx?.close();
});

it("opens a bot of each of the person's own servers in place: read, streamed and sent through this computer's server, each with a session of its own that no page or file ever holds", async () => {
  // Until main opens a session, a server's key is no place this computer's server knows; a made-up key never is.
  expect(await codeOf(await page(`/api/bots/${keyMini}:${ada.id}`))).toBe("place_unsupported");
  expect(await codeOf(await page("/api/bots/sdeadbeef:scout"))).toBe("place_unsupported");
  expect(await together.openInPlace("computer", ada.id, { place: "sdeadbeef" })).toEqual({ ok: false });
  expect(await together.openInPlace("computer", "nobody", { place: keyMini })).toEqual({ ok: false });
  expect(await together.openInPlace("computer", bo.id, { place: keyMini })).toEqual({ ok: false });
  expect(told).toEqual([]);
  // My Cloud's key is as it was: a place without a session yet.
  expect(await codeOf(await page("/api/bots/cloud:scout"))).toBe("place_closed");

  expect(await together.openInPlace("computer", ada.id, { place: keyMini })).toEqual({ ok: true });
  expect(await together.openInPlace("computer", bo.id, { place: keyVps })).toEqual({ ok: true });
  const tokenMini = tokenOf(keyMini)!, tokenVps = tokenOf(keyVps)!;
  expect(tokenMini).toMatch(/^omb_sess_/);
  expect(tokenVps).not.toBe(tokenMini);
  expect((await sessionsAt(mini)).length).toBe(1);

  const opened = await read(`${keyMini}:${ada.id}`);
  expect(opened.status, await opened.clone().text()).toBe(200);
  const text = await opened.text();
  const { bot: shown } = JSON.parse(text) as { bot: { id: string; threadId: string; name: string } };
  expect([shown.id, shown.threadId, shown.name]).toEqual([`${keyMini}:${ada.id}`, `${keyMini}:${ada.threadId}`, "Ada"]);
  const other = await read(`${keyVps}:${bo.id}`);
  expect(((await other.json()) as { bot: { id: string; name: string } }).bot).toMatchObject({ id: `${keyVps}:${bo.id}`, name: "Bo" });
  // One server's ids under the other's key reach nobody's bot.
  expect((await page(`/api/bots/${keyVps}:${ada.id}`)).status).toBeGreaterThanOrEqual(400);

  // The live stream, open before the send: the server's turn arrives on it while it runs.
  const stop = new AbortController();
  const stream = await page(`/api/places/${keyMini}/events?bot=${encodeURIComponent(shown.id)}`, { signal: stop.signal });
  expect(stream.status).toBe(200);
  const reader = stream.body!.getReader(), decoder = new TextDecoder();
  let said = "";
  const frames = () => said.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as { kind: string; threadId?: string; message?: { role?: string; text?: string } });
  const until = async (found: () => boolean) => { while (!found()) { const { value, done } = await reader.read(); if (done) throw new Error(`stream ended:\n${said}`); said += decoder.decode(value, { stream: true }); } };
  await until(() => frames().some((frame) => frame.kind === "hello"));
  const sent = await page(`/api/bots/${encodeURIComponent(shown.id)}/messages`, { method: "POST", body: JSON.stringify({ threadId: shown.threadId, text: "say hello from the mini" }) });
  expect(sent.status, await sent.clone().text()).toBeLessThan(300);
  await until(() => frames().some((frame) => frame.kind === "message" && frame.message?.role === "bot"));
  expect(frames().filter((frame) => frame.kind === "message").every((frame) => frame.threadId === shown.threadId)).toBe(true);
  stop.abort();
  const { body: there } = await mini.as("GET", `/api/threads/${ada.threadId}/messages?limit=10`);
  expect((there.messages as Array<{ text?: string }>).some((message) => message.text === "say hello from the mini")).toBe(true);
  expect((await vps.as("GET", `/api/threads/${bo.threadId}/messages?limit=10`)).body.messages.some((message: { text?: string }) => message.text === "say hello from the mini")).toBe(false);

  // The whole bot, its settings included, but never an address only the server's own machine can open, another bot
  // of the server's, and only for the app's own window.
  expect((await page(`/api/bots/${keyMini}:${ada.id}/soul`)).status).toBe(200);
  expect(await codeOf(await page(`/api/bots/${keyMini}:${ada.id}/computer/join`, { method: "POST", body: "{}" }))).toBe("place_unsupported");
  expect(await codeOf(await page(`/api/bots/${keyVps}:${ada.id}`))).toBe("place_unsupported");
  expect((await fetch(`${fx.desktopBase}/api/bots/${keyMini}:${ada.id}`)).status).toBeGreaterThanOrEqual(400);

  // No page is ever given a session or an address: not in what it reads, streams, or is told about its places.
  const shownToPages = [text, said, JSON.stringify(together.state("computer"))].join("\n");
  for (const secret of [tokenMini, tokenVps, mini.token, vps.token, mini.base, vps.base, frontBase]) expect(shownToPages.includes(secret), secret).toBe(false);
  // No file anywhere holds either session: this computer's data, the app's own files, or the servers' (which keep a hash).
  const scan = { followLinks: true, skipDirs: ["node_modules"] };
  expect([...filesHolding(fx.root, tokenMini, scan), ...filesHolding(fx.root, tokenVps, scan)]).toEqual([]);
  // Each session is its own server's: the other one refuses it.
  expect((await fetch(`${vps.base}/api/bots`, { headers: { authorization: `Bearer ${tokenMini}` } })).status).toBe(401);
  expect(frontSaw.some((one) => one.authorization === `Bearer ${tokenMini}`)).toBe(false);
}, hostTimeout(180_000));

it("a file for a bot open in place is kept on its server under the page's own name for it, read back by the message that names it, and dropped there when it is taken off", async () => {
  const bot = `${keyMini}:${ada.id}`, thread = `${keyMini}:${ada.threadId}`;
  const pdf = new Uint8Array([1, 2, 3, 4, 5]);
  const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
  const first = "6d1f0c2e-2222-4333-8444-955566667777", shot = "7c2a1b0d-2222-4333-8444-955566667777", spare = "8d3b2c1e-3333-4444-8555-966677778888";
  const named = (uploadId: string) => `${keyMini}--${uploadId}`;
  const keptOn = (name: string) => join(mini.dataDir, "attachments", name);
  const upload = (kind: "files" | "attachments", query: string, type: string, body: Uint8Array) =>
    page(`/api/places/${keyMini}/${kind}?${query}`, { method: "POST", headers: { "content-type": type }, body });
  const uploaded = await upload("files", `name=brief.pdf&uploadId=${first}`, "application/pdf", pdf);
  expect(uploaded.status, await uploaded.clone().text()).toBe(201);
  // Kept on the server, where the bot reads it. The page is answered with a name of its own for the file, as for any file
  // of that server's, and never with the path it has there.
  expect(await uploaded.json()).toEqual({ path: `${named(first)}.pdf`, name: "brief.pdf", mime: "application/pdf", bytes: 5 });
  expect(existsSync(keptOn(`${first}.pdf`))).toBe(true);
  const picture = await upload("attachments", `uploadId=${shot}`, "image/png", png);
  expect(picture.status, await picture.clone().text()).toBe(201);
  expect(await picture.json()).toEqual({ path: `${named(shot)}.png`, mime: "image/png", bytes: png.byteLength });
  // A picture the page can name is shown from this computer's server, as any picture of a bot open in place is.
  const shown = await page(`/api/attachments/${named(shot)}.png`);
  expect([shown.status, shown.headers.get("content-type"), new Uint8Array(await shown.arrayBuffer())]).toEqual([200, "image/png", png]);

  // Sent as any message is: its text names both as the page does, and the server is told its own paths for them.
  const tag = (kind: "file" | "image", path: string, name: string) => `<attached-${kind} path="${path}" name="${name}" />`;
  const sent = await page(`/api/bots/${encodeURIComponent(bot)}/messages`, { method: "POST", body: JSON.stringify({ threadId: thread, text: `See this.\n\n${tag("file", `${named(first)}.pdf`, "brief.pdf")}\n\n${tag("image", `${named(shot)}.png`, "shot.png")}` }) });
  expect(sent.status, await sent.clone().text()).toBeLessThan(300);
  const { messages: stored } = (await mini.as("GET", `/api/threads/${ada.threadId}/messages?limit=100`)).body as { messages: Array<{ role?: string; text?: string }> };
  const mine = stored.find((message) => message.role === "user" && message.text?.includes('name="brief.pdf"'))?.text ?? "";
  const namedThere = (kind: "file" | "image") => new RegExp(`<attached-${kind} path="([^"]*)"`).exec(mine)?.[1] ?? "";
  // On the server, the message names each file where the server keeps it: a real file, and never one of the page's names.
  expect([namedThere("file").endsWith(`${first}.pdf`), namedThere("image").endsWith(`${shot}.png`)]).toEqual([true, true]);
  expect([namedThere("file"), namedThere("image")].every((path) => existsSync(path) && !path.includes(keyMini))).toBe(true);

  // Read back, both are the page's names again, and each is read through the message that names it: where the server
  // keeps them is never shown here.
  type Read = { id: string; text?: string };
  const mineAgain = (message: Read) => message.text?.includes('name="brief.pdf"') === true;
  let again: Read | undefined;
  for (let tries = 0; tries < 50 && !again; tries += 1) {
    // The thread has more than a page by now: its newest messages are asked for.
    const { messages } = (await page(`/api/threads/${encodeURIComponent(thread)}/messages?limit=100`).then((response) => response.json())) as { messages: Read[] };
    again = messages.find(mineAgain);
    if (!again) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(again?.text).toContain(`See this.\n\n${tag("file", `${named(first)}.pdf`, "brief.pdf")}\n\n${tag("image", `${named(shot)}.png`, "shot.png")}`);
  expect(again?.text).not.toContain(mini.dataDir);
  const file = await page(`/api/threads/${encodeURIComponent(thread)}/messages/${encodeURIComponent(again!.id)}/file`, { method: "POST", body: JSON.stringify({ path: `${named(first)}.pdf` }) });
  expect([file.status, new Uint8Array(await file.arrayBuffer())]).toEqual([200, pdf]);

  // A file a message uses stays, by the server's own rule. An upload taken off its message before sending is dropped
  // on the server, by the page's name for it.
  const unsent = await upload("files", `name=spare.pdf&uploadId=${spare}`, "application/pdf", pdf);
  expect(unsent.status, await unsent.clone().text()).toBe(201);
  expect((await page(`/api/attachments/${named(first)}.pdf`, { method: "DELETE" })).status).toBe(409);
  expect((await page(`/api/attachments/${named(spare)}.pdf`, { method: "DELETE" })).status).toBe(200);
  for (let tries = 0; tries < 50 && existsSync(keptOn(`${spare}.pdf`)); tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  expect([existsSync(keptOn(`${spare}.pdf`)), existsSync(keptOn(`${first}.pdf`)), existsSync(keptOn(`${shot}.png`))]).toEqual([false, true, true]);
}, hostTimeout(180_000));

it("recovers after a sign-out: one revoked at the server is replaced on the next click, and one the window signed out of comes back once it signs in again", async () => {
  const before = tokenOf(keyMini)!;
  // The person removes "This computer's window" in that server's Devices.
  const [device] = await sessionsAt(mini);
  expect((await mini.as("DELETE", `/api/auth/sessions/${device!.id}`)).status).toBeLessThan(300);
  expect(await codeOf(await page(`/api/bots/${keyMini}:${ada.id}`))).toBe("place_signin");
  // This computer's server dropped the refused session at once: the key is no place until main opens a new one.
  expect(await codeOf(await page(`/api/bots/${keyMini}:${ada.id}`))).toBe("place_unsupported");
  expect(await together.openInPlace("computer", ada.id, { place: keyMini, fresh: true })).toEqual({ ok: true });
  const fresh = tokenOf(keyMini)!;
  expect(fresh).not.toBe(before);
  for (let tries = 0; tries < 50 && (await page(`/api/bots/${keyMini}:${ada.id}`)).status !== 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  expect((await page(`/api/bots/${keyMini}:${ada.id}`)).status).toBe(200);

  // The window is signed out of the server: its place says so, and its session goes, at the server too.
  signedOut.add(mini.base);
  expect((await look()).places!.find((place) => place.key === keyMini)!.state).toBe("signed-out");
  expect(tokenOf(keyMini)).toBeNull();
  expect(await refused(`${keyMini}:${ada.id}`)).toBe("place_unsupported");
  expect(await sessionsAt(mini)).toEqual([]);
  expect((await fetch(`${mini.base}/api/bots`, { headers: { authorization: `Bearer ${fresh}` } })).status).toBe(401);
  expect(await together.openInPlace("computer", ada.id, { place: keyMini })).toEqual({ ok: false });
  // The other server's bot stayed open throughout.
  expect((await page(`/api/bots/${keyVps}:${bo.id}`)).status).toBe(200);

  signedOut.delete(mini.base);
  expect((await look()).places!.find((place) => place.key === keyMini)!.state).toBe("ready");
  expect(await together.openInPlace("computer", ada.id, { place: keyMini })).toEqual({ ok: true });
  expect((await read(`${keyMini}:${ada.id}`)).status).toBe(200);
  expect((await sessionsAt(mini)).length).toBe(1);
}, hostTimeout(180_000));

it("a server that others sign in to now is no longer the person's own: its session is taken from this computer's server and signed out there", async () => {
  const token = tokenOf(keyMini)!;
  expect((await mini.as("PATCH", "/api/config", { signIn: { members: ["friend@example.test"] } })).status).toBe(200);
  const state = await look();
  expect(state.places!.some((place) => place.key === keyMini)).toBe(false);
  expect(tokenOf(keyMini)).toBeNull();
  expect(await refused(`${keyMini}:${ada.id}`)).toBe("place_unsupported");
  expect(await together.openInPlace("computer", ada.id, { place: keyMini })).toEqual({ ok: false });
  expect((await fetch(`${mini.base}/api/bots`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  expect((await page(`/api/bots/${keyVps}:${bo.id}`)).status).toBe(200);
}, hostTimeout(180_000));

it("another server answering at a saved address takes the place's session away, and is never sent it", async () => {
  const token = tokenOf(keyVps)!;
  frontSaw.length = 0;
  // The address now leads to the other server.
  frontTarget = mini.base;
  const state = await look();
  expect(state.places!.some((place) => place.key === keyVps)).toBe(false);
  expect(tokenOf(keyVps)).toBeNull();
  expect(await refused(`${keyVps}:${bo.id}`)).toBe("place_unsupported");
  expect(await together.openInPlace("computer", bo.id, { place: keyVps })).toEqual({ ok: false });
  await look();
  const reached = frontSaw.filter((one) => one.target === mini.base);
  expect(reached.length).toBeGreaterThan(0);
  expect(reached.some((one) => one.authorization === `Bearer ${token}`)).toBe(false);
  // The real server, still where it was, keeps a session nobody uses until it is back at that address.
  frontTarget = vps.base;
  await chat.reconcile();
  expect((await fetch(`${vps.base}/api/bots`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
}, hostTimeout(180_000));
