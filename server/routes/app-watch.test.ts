import { describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { WatchAsk, WatchAsker } from "../app-watch/ask.ts";
import { createAppWatchRoutes, createWatchAppToolRoutes } from "./app-watch.ts";
import { PASS, type RouteContext } from "./table.ts";

const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const GUEST = { kind: "session", scopes: ["client"], session: { id: "s1", role: "guest" } } as unknown as RequestAuth;

async function ask(path: string, { method = "POST", auth = OWNER, off = false } = {}) {
  const stopFollowing = vi.fn(), start = vi.fn(async () => null), stop = vi.fn(() => true), sent: { status?: number; body?: unknown } = {};
  const answer = await createAppWatchRoutes({ watch: () => (off ? null : { stopFollowing, start, stop, arrive: () => true, list: async () => ({ watches: [], canWatch: [] }) }) })({
    path, method, auth, json: (_res: unknown, status: number, body: unknown) => { sent.status = status; sent.body = body; },
  } as unknown as RouteContext);
  return { answer, stopped: stopFollowing.mock.calls.flat(), ...sent };
}

it("stops following one conversation for the owner, and says ok again when it is already closed", async () => {
  expect(await ask("/api/threads/t-1/app-follows/f-1/stop")).toMatchObject({ status: 200, body: { ok: true }, stopped: ["t-1", "f-1"] });
  expect(await ask("/api/threads/t-1/app-follows/f-1/stop", { off: true })).toMatchObject({ status: 200, stopped: [] });
});

it("lets a guest stop nothing, and answers nothing else", async () => {
  expect(await ask("/api/threads/t-1/app-follows/f-1/stop", { auth: GUEST })).toMatchObject({ status: 403, stopped: [] });
  expect(await ask("/api/threads/t-1/app-follows/f-1/stop", { method: "GET" })).toMatchObject({ status: 405, stopped: [] });
  for (const path of ["/api/threads/t-1/app-follows", "/api/threads/t-1/app-follows/f-1", "/api/threads/t-1/app-follows/a/b/stop"]) expect((await ask(path)).answer).toBe(PASS);
});

it("a move switches on what it brought, or the record it kept, for the owner only", async () => {
  const arrive = vi.fn((_botId: string, record?: unknown) => record !== "no record");
  const call = async (body: unknown, auth = OWNER, watch = true) => {
    const sent: { status?: number; body?: unknown } = {};
    await createAppWatchRoutes({ watch: () => (watch ? { arrive } as never : null) })({ path: "/api/app-watch/b1", method: "PATCH", auth, readBody: async () => body,
      json: (_res: unknown, status: number, answer: unknown) => { sent.status = status; sent.body = answer; } } as unknown as RouteContext);
    return sent.status;
  };
  expect([await call({ enabled: true }), await call({ enabled: true, record: { enabled: true } })]).toEqual([200, 200]);
  expect(arrive.mock.calls).toEqual([["b1", undefined], ["b1", { enabled: true }]]);
  expect([await call({ enabled: true, record: "no record" }), await call({ enabled: false }), await call(undefined)]).toEqual([400, 400, 400]);
  expect([await call({ enabled: true }, GUEST), await call({ enabled: true }, OWNER, false)]).toEqual([403, 404]);
  expect(arrive).toHaveBeenCalledTimes(3);
});

describe("the watches", () => {
  const LIST = { watches: [{ id: "w1", botId: "b1", app: "gmail", appName: "Gmail", accountId: "ca_1", account: "me@x.com" }], canWatch: [] };
  const NOTE = { key: "watch.card.offerNoAccount" as const, params: { app: "Gmail" } };
  async function call(method: string, path: string, { auth = OWNER, body, watch = true, note = null as typeof NOTE | null } = {} as { auth?: RequestAuth; body?: unknown; watch?: boolean; note?: typeof NOTE | null }) {
    const start = vi.fn(async (_input: unknown) => note), stop = vi.fn((id: string) => id === "w1"), sent: { status?: number; body?: unknown } = {};
    await createAppWatchRoutes({ watch: () => (watch ? { stopFollowing: () => {}, start, stop, arrive: () => true, list: async () => LIST } : null) })({
      path, method, auth, readBody: async () => body, json: (_res: unknown, status: number, answer: unknown) => { sent.status = status; sent.body = answer; },
    } as unknown as RouteContext);
    return { ...sent, started: start.mock.calls.map(([input]) => input), stopped: stop.mock.calls.flat() };
  }
  const ONE = { botId: "b1", app: "gmail", accountId: "ca_1" };

  it("are listed, started and stopped by the owner, each answer with the list as it is now", async () => {
    expect(await call("GET", "/api/app-watch")).toMatchObject({ status: 200, body: { available: true, ...LIST } });
    expect(await call("POST", "/api/app-watch", { body: ONE })).toMatchObject({ status: 200, body: { available: true, ...LIST }, started: [ONE] });
    expect(await call("POST", "/api/app-watch/w1/stop")).toMatchObject({ status: 200, body: { available: true, ...LIST }, stopped: ["w1"] });
    // One that is stopped already is what the person asked for.
    expect(await call("POST", "/api/app-watch/w2/stop")).toMatchObject({ status: 200 });
  });

  it("say in plain words why one was not started, and take nothing else than a bot, an app and an account", async () => {
    expect(await call("POST", "/api/app-watch", { body: ONE, note: NOTE })).toMatchObject({ status: 409, body: { error: "Gmail is not connected any more. Connect it in Apps.", errorKey: NOTE.key, errorParams: NOTE.params } });
    for (const body of [undefined, {}, { ...ONE, botId: 1 }, { botId: "b1" }, { ...ONE, threadId: "t" }]) expect(await call("POST", "/api/app-watch", { body })).toMatchObject({ status: 400, started: [] });
    expect((await call("DELETE", "/api/app-watch")).status).toBe(405);
    expect((await call("GET", "/api/app-watch/w1/stop")).status).toBe(405);
  });

  it("on a Cloud, a guest cannot start, stop or read it", async () => {
    for (const [method, path] of [["GET", "/api/app-watch"], ["POST", "/api/app-watch"], ["POST", "/api/app-watch/w1/stop"]] as const) {
      expect(await call(method, path, { auth: GUEST, body: ONE }), path).toMatchObject({ status: 403, started: [], stopped: [] });
    }
  });

  it("are not available on a team's place, which the list says", async () => {
    expect(await call("GET", "/api/app-watch", { watch: false })).toMatchObject({ status: 200, body: { available: false, watches: [], canWatch: [] } });
    expect(await call("POST", "/api/app-watch", { watch: false, body: ONE })).toMatchObject({ status: 404 });
    expect(await call("POST", "/api/app-watch/w1/stop", { watch: false })).toMatchObject({ status: 404 });
  });
});

describe("the bot's watch_app call", () => {
  const TURN = { owned: true, room: false, depth: 0, handedOff: false, routineRun: false, outsideDriven: false, personStarted: true, guest: false };
  async function call(body: unknown, turn = {}, watch = true) {
    const tool = vi.fn(async (_asker: WatchAsker, _ask: WatchAsk) => ({ ok: true, text: "Done." })), sent: { status?: number; body?: unknown } = {};
    await createWatchAppToolRoutes({ watch: () => (watch ? { tool } : null), requireActive: () => {}, readBody: async () => body, botId: () => "b1", threadId: () => "t1", turn: () => ({ ...TURN, ...turn }) })({
      path: "/api/internal/watch-app", method: "POST", json: (_res: unknown, status: number, answer: unknown) => { sent.status = status; sent.body = answer; },
    } as unknown as RouteContext);
    return { ...sent, asked: tool.mock.calls[0] };
  }

  it("says whose turn it is, by the server's own records", async () => {
    expect(await call({ action: "rule", rule: "Not the shop" })).toMatchObject({ status: 200, body: { text: "Done." }, asked: [{ botId: "b1", threadId: "t1", own: true }, { action: "rule", rule: "Not the shop" }] });
    for (const turn of [{ depth: 1 }, { handedOff: true }, { routineRun: true }, { outsideDriven: true }, { personStarted: false }]) {
      expect((await call({ action: "status" }, turn)).asked?.[0], JSON.stringify(turn)).toMatchObject({ own: false });
    }
  });

  it("answers nothing in a room, to a guest, in a chat of another bot, or where no bot watches", async () => {
    for (const turn of [{ room: true }, { guest: true }, { owned: false }]) expect(await call({ action: "status" }, turn), JSON.stringify(turn)).toMatchObject({ status: 403, asked: undefined });
    expect(await call({ action: "status" }, {}, false)).toMatchObject({ status: 404 });
    expect(await call({ action: "delete" })).toMatchObject({ status: 400 });
  });
});
