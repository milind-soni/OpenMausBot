// The owner of a personal My Cloud speaks from the Mac app with no emailed approval: the app's own main-process speech code
// (electron/room-speech-main.mjs), signed in the way its Cloud window is, against real servers. Everyone else, and every
// other place, keeps today's approval. Disposable homes and the synthetic Claude CLI; no microphone and no network.
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { request } from "node:http";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installRoomSpeech } from "../electron/room-speech-main.mjs";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Answer = { status: number; body: any };
type Ask = (method: string, path: string, body?: unknown) => Promise<Answer>;

let fx: CloudSendFixture, selfHosted: Awaited<ReturnType<CloudSendFixture["addServer"]>>, origin: string;
let botId: string, botThread: string;

const parse = (text: string) => { try { return JSON.parse(text); } catch { return null; } };
const randomId = (name: string) => `${name}-${randomBytes(12).toString("hex")}`;

/** A request with the Host the edge forwards, which fetch() here replaces with the address it calls. */
const forwarded = (url: string, { method = "GET", headers, body, signal }: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal | null }) =>
  new Promise<Response>((resolve, reject) => {
    const sent = request(url, { method, headers, signal: signal ?? undefined }, (answer) => {
      const cookies = answer.headers["set-cookie"] ?? [];
      resolve(new Response(Readable.toWeb(answer) as ReadableStream, { status: answer.statusCode, headers: [["content-type", String(answer.headers["content-type"])], ...cookies.map((value): [string, string] => ["set-cookie", value])] }));
    });
    sent.on("error", reject).end(body);
  });

/** What the page and main send with one sign-in, straight to the server that `base` names. */
function browser(base: string, edge: Record<string, string>, cookie: string) {
  const asked: string[] = [];
  const send = (path: string, init: { method?: string; body?: string; signal?: AbortSignal | null } = {}) => {
    asked.push(`${init.method ?? "GET"} ${path}`);
    return forwarded(base + path, { ...init,
      headers: { ...edge, "sec-fetch-site": "same-origin", ...(init.body ? { "content-type": "application/json" } : {}), cookie } });
  };
  const ask: Ask = async (method, path, body) => {
    const response = await send(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: parse(await response.text()) };
  };
  return { asked, send, ask, cookie };
}

async function redeem(base: string, edge: Record<string, string>, code: string) {
  const paired = await forwarded(`${base}/api/auth/pair`, { method: "POST", headers: { ...edge, "content-type": "application/json" }, body: JSON.stringify({ code, cookie: true, label: "OpenMausBot app" }) });
  expect(paired.status, await paired.clone().text()).toBe(200);
  return browser(base, edge, paired.headers.get("set-cookie")!.split(";")[0]!);
}

/** The Mac app's Cloud window signs in like this (electron/home-window.mjs). */
const cloudWindow = async () => redeem(fx.cloudBase, fx.edge, (await fx.grant("OpenMausBot app (Cloud)")).code);
type Window = Awaited<ReturnType<typeof cloudWindow>>;

/** The Mac app around that window: Electron stood in for, the microphone a sink the test speaks into. */
function macApp(window: Window) {
  const handlers: Array<(event: any, ...args: any[]) => Promise<any>> = [], heard: any[] = [], ended: unknown[][] = [];
  const dialogs: string[] = [], codes: string[] = [];
  const page = Object.assign(new EventEmitter(), {
    mainFrame: {}, isFocused: () => true, isDestroyed: () => false, getURL: () => `${origin}/app`,
    send: (_channel: string, _key: string, ...status: unknown[]) => { ended.push(status); },
    session: {
      cookies: Object.assign(new EventEmitter(), { get: async () => [{ domain: new URL(origin).hostname, name: window.cookie.split("=")[0]!, value: window.cookie.split("=")[1]! }] }),
      fetch: (url: string, init: { method?: string; body?: string; signal?: AbortSignal }) => window.send(url.replace(origin, ""), init),
    },
  });
  const parent = { isFocused: () => true, isDestroyed: () => false };
  installRoomSpeech({
    ipcMain: { on: () => {}, handle: (_name, action) => handlers.push(action as (typeof handlers)[number]) },
    speech: { busy: () => false, start: (sink) => { heard.push(sink); }, stop: () => {} },
    // Its emailed code (electron/speech-enrollment.mjs), which a customer's Cloud can't send.
    enrolledMac: async () => { codes.push("asked"); throw new Error("Mac approval unavailable"); },
    selectedOrigin: () => origin, ownCloudPage: () => true, placeTurn: () => 1, parent: () => parent, t: (key) => key,
    dialog: { showMessageBox: async (_parent, { message }) => { dialogs.push(message); return { response: 1 }; } },
    nativeImage: { createEmpty: () => null }, Menu: { buildFromTemplate: (items) => items },
    Tray: class { setTitle() {} setContextMenu() {} destroy() {} },
  });
  const key = randomBytes(12).toString("hex");
  const invoke = (action: string, id?: string, threadId?: string, meetingId?: string): Promise<boolean> =>
    handlers[0]!({ sender: page, senderFrame: page.mainFrame }, action, key, id, threadId, undefined, meetingId);
  return { invoke, dialogs, codes, ended, microphones: () => heard.length, say: (text: string) => heard.at(-1).transcript({ text, partial: false }) };
}

async function meeting(window: Window) {
  const made = await window.ask("POST", "/api/groups", { memberIds: [botId], name: randomId("Standup"), setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const client = randomId("window");
  const started = await window.ask("POST", `/api/groups/${made.body.group.id}/meetings`, { client, title: "Meeting", sendId: randomId("start") });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  return { client, room: made.body.group.id as string, id: started.body.meeting.id as string, threadId: started.body.meeting.threadId as string };
}

const said = async (threadId: string) => ((await fx.onCloud("GET", `/api/threads/${threadId}/messages`)).body.messages as Array<{ role: string; text?: string }>)
  .filter((message) => message.role === "user").map((message) => message.text);

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-1", name: "Acme" } });
  origin = fx.edge.origin;
  selfHosted = await fx.addServer("Studio");
  const created = await fx.onCloud("POST", "/api/bots", { name: "Ana" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  botId = created.body.bot.id;
  botThread = created.body.bot.threadId;
}, hostTimeout(180_000));

afterAll(async () => { await fx?.close(); });

describe("the owner of a personal My Cloud, in the Mac app", () => {
  it("speaks a line in a voice meeting, which is stored, after one Mac confirmation and no emailed code", async () => {
    const window = await cloudWindow(), mac = macApp(window), call = await meeting(window);
    expect(await mac.invoke("begin", call.room, call.threadId, call.id), JSON.stringify([mac.ended, window.asked])).toBe(true);
    expect(await mac.invoke("listen")).toBe(true);
    await mac.say("Ana, what is new?");
    expect(mac.ended).toEqual([["sent"]]);
    await expect.poll(() => said(call.threadId), { timeout: hostTimeout(15_000) }).toContain("Ana, what is new?");
    expect(mac.dialogs).toEqual(["native.roomSpeech.ask"]);
    expect(mac.codes).toEqual([]);
    expect(window.asked.filter((asked) => asked.includes("/api/speech/"))).toEqual([]);
  });

  it("speaks a line in a Take turns call with one bot the same way", async () => {
    const window = await cloudWindow(), mac = macApp(window);
    expect(await mac.invoke("direct", botId, botThread), JSON.stringify([mac.ended, window.asked])).toBe(true);
    expect(await mac.invoke("listen")).toBe(true);
    await mac.say("What is on today?");
    expect(mac.ended).toEqual([["sent"]]);
    await expect.poll(() => said(botThread), { timeout: hostTimeout(15_000) }).toContain("What is on today?");
    expect(mac.dialogs).toEqual(["native.directSpeech.ask"]);
    expect(mac.codes).toEqual([]);
    expect(window.asked.filter((asked) => asked.includes("/api/speech/"))).toEqual([]);
  });

  for (const how of ["signs out", "is removed from another device"] as const) {
    it(`stops at once when it ${how}`, async () => {
      const window = await cloudWindow(), mac = macApp(window), call = await meeting(window);
      expect(await mac.invoke("begin", call.room, call.threadId, call.id)).toBe(true);
      expect(await mac.invoke("listen")).toBe(true);
      const sessionId = (await window.ask("GET", "/api/auth/session")).body.id as string;
      const look = await window.ask("POST", `/api/groups/${call.room}/speech`, { threadId: call.threadId, meetingId: call.id });
      expect(look.status).toBe(200);
      const ended = how === "signs out" ? await window.ask("POST", "/api/auth/logout", {}) : await fx.onCloud("DELETE", `/api/auth/sessions/${sessionId}`);
      expect(ended.status, JSON.stringify(ended.body)).toBeLessThan(300);
      await mac.say("Is anyone there?");
      expect(mac.ended.map(([status]) => status)).toEqual(["ended"]);
      expect(await mac.invoke("listen")).toBe(false);
      const late = await window.ask("POST", `/api/groups/${call.room}/speech`, { threadId: call.threadId, meetingId: call.id, audience: look.body.audience, text: "Is anyone there?" });
      expect(late.status).toBe(401);
      expect(await said(call.threadId)).not.toContain("Is anyone there?");
    });
  }
});

describe("a meeting whose microphone never opened", () => {
  const threads = async (room: string) => ((await fx.onCloud("GET", "/api/bots?messages=0")).body.groups as Array<{ id: string; tasks: Array<{ threadId: string }> }>)
    .find((group) => group.id === room)!.tasks.map((task) => task.threadId);

  it("leaves no thread and no record in the room, and a new meeting can start", async () => {
    const window = await cloudWindow(), call = await meeting(window), client = randomId("window");
    expect(await threads(call.room)).toContain(call.threadId);
    const end = (extra: object) => window.ask("POST", `/api/groups/${call.room}/meetings/${call.id}/end`, { client: call.client, ...extra });
    expect((await window.ask("POST", `/api/groups/${call.room}/meetings/${call.id}/end`, { client, unopened: true })).status).toBe(403);
    expect((await end({ unopened: true })).body).toEqual({ discarded: true });
    expect(await threads(call.room)).not.toContain(call.threadId);
    expect((await end({ unopened: true })).status).toBe(404);
    const again = await window.ask("POST", `/api/groups/${call.room}/meetings`, { client: call.client, title: "Meeting", sendId: randomId("start") });
    expect(again.status).toBe(201);
  });

  it("leaves no thread when the app went away and the person starts another", async () => {
    const window = await cloudWindow(), call = await meeting(window);
    const again = await window.ask("POST", `/api/groups/${call.room}/meetings`, { client: call.client, title: "Meeting", sendId: randomId("start") });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(await threads(call.room)).not.toContain(call.threadId);
    expect(await threads(call.room)).toContain(again.body.meeting.threadId);
  });

  it("keeps the thread once something was said in it", async () => {
    const window = await cloudWindow(), mac = macApp(window), call = await meeting(window);
    expect(await mac.invoke("begin", call.room, call.threadId, call.id)).toBe(true);
    expect(await mac.invoke("listen")).toBe(true);
    await mac.say("Hello everyone");
    const ended = await window.ask("POST", `/api/groups/${call.room}/meetings/${call.id}/end`, { client: call.client, unopened: true });
    expect(ended.body).toMatchObject({ meeting: { state: "ended" } });
    expect(await threads(call.room)).toContain(call.threadId);
  });
});

describe("everyone else keeps the approval", () => {
  /** This session's own answers: what GET /api/auth/session says, and a line it confirmed to one bot with no grant. */
  async function oneLine(ask: Ask, id: string, threadId: string) {
    const target = { threadId, callId: randomId("call") };
    const session = await ask("GET", "/api/auth/session");
    const look = await ask("POST", `/api/bots/${id}/speech`, target);
    const line = await ask("POST", `/api/bots/${id}/speech`, { ...target, audience: look.body?.audience ?? "a".repeat(64), text: "No approval", sendId: randomId("line") });
    return { says: session.body?.speechApproval, look: look.status, line: line.status, code: line.body?.code };
  }
  const refused = { says: "mac", look: 200, line: 403, code: "speech_approval_required" };

  it("takes the owner's cookie, but never the same session's bearer, on My Cloud", async () => {
    const { ask } = await cloudWindow();
    expect(await oneLine(ask, botId, botThread)).toEqual({ says: "none", look: 200, line: 202, code: undefined });
    expect(await oneLine(fx.onCloud, botId, botThread)).toEqual(refused);
  });

  it("refuses a token handed to a terminal or an operator, sent as a cookie too", async () => {
    const owner = await cloudWindow(), name = owner.cookie.split("=")[0]!;
    const asCookie = async (token: string) => oneLine(browser(fx.cloudBase, fx.edge, `${name}=${token}`).ask, botId, botThread);
    const send = async (path: string, body: object) => {
      const answer = await forwarded(fx.cloudBase + path, { method: "POST", headers: { ...fx.edge, "content-type": "application/json" }, body: JSON.stringify(body) });
      return parse(await answer.text());
    };
    const paired = await send("/api/auth/pair", { code: (await fx.grant("Operator")).code, label: "Operator" });
    expect(await asCookie(paired.token)).toEqual(refused);
    const phone = await send("/api/pair", { credential: (await fx.grant("Phone")).code, deviceName: "Phone" });
    expect(await asCookie(phone.token)).toEqual(refused);

    const verifier = randomBytes(32).toString("base64url");
    const login = await send("/api/auth/cli-login", { label: "Terminal", scope: "admin", verifierHash: createHash("sha256").update(verifier).digest("base64url") });
    expect((await owner.ask("POST", `/api/auth/cli-login/${login.id}/allow`, {})).status).toBe(200);
    expect(await asCookie((await send(`/api/auth/cli-login/${login.id}`, { verifier })).token)).toEqual(refused);
  });

  it("refuses a line a page elsewhere sends with the owner's cookie", async () => {
    const window = await cloudWindow(), target = { threadId: botThread, callId: randomId("call") };
    const look = await window.ask("POST", `/api/bots/${botId}/speech`, target);
    const line = await forwarded(`${fx.cloudBase}/api/bots/${botId}/speech`, { method: "POST", headers: { ...fx.edge, origin: "https://elsewhere.example", "sec-fetch-site": "cross-site", "content-type": "application/json", cookie: window.cookie },
      body: JSON.stringify({ ...target, audience: look.body.audience, text: "From elsewhere", sendId: randomId("line") }) });
    expect(line.status).toBe(403);
    expect(await said(botThread)).not.toContain("From elsewhere");
  });

  it("refuses an access token kept as a cookie, and opens no sign-in for a guest", async () => {
    const owner = await cloudWindow();
    const token = await owner.ask("POST", "/api/auth/pairing", { label: "Script", tokenTtlMs: 60 * 60_000 });
    expect(token.status, JSON.stringify(token.body)).toBe(200);
    expect(await oneLine((await redeem(fx.cloudBase, fx.edge, token.body.code)).ask, botId, botThread)).toEqual(refused);

    // No guest can sign in to a personal My Cloud at all: the code itself is refused.
    const guest = await owner.ask("POST", "/api/auth/pairing", { label: "Guest", scopes: ["client"] });
    expect(guest).toMatchObject({ status: 403, body: { code: "cloud_personal" } });
  });

  it("refuses Team Cloud's owner, a self-hosted server's owner and this computer's", async () => {
    const team = fx.team!, person = { email: "olive@acme.test", role: "owner" as const };
    const olive = await redeem(team.base, fx.edge, (await team.grant(person)).code);
    const shared = (await olive.ask("GET", "/api/bots?messages=0")).body.bots[0];
    expect(await oneLine(olive.ask, shared.id, shared.threadId)).toEqual(refused);

    const edge = { host: new URL(selfHosted.base).host, origin: selfHosted.base };
    const code = (await selfHosted.as("POST", "/api/auth/pairing", { label: "My desktop" })).body.code as string;
    const studio = await redeem(selfHosted.base, edge, code);
    const own = (await studio.ask("GET", "/api/bots?messages=0")).body.bots[0];
    expect(await oneLine(studio.ask, own.id, own.threadId)).toEqual({ ...refused, says: undefined });

    const here = (await fx.local("GET", "/api/bots?messages=0")).body.bots[0];
    const local = await oneLine(fx.local, here.id, here.threadId);
    expect(local.says).toBeUndefined();
    expect(local.line).toBe(403);
  });
});
