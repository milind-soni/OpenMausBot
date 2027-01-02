import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

async function refusedWith(sessionStatus: number) {
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (path) => path === "/api/auth/session"
    ? new Response(JSON.stringify(sessionStatus === 200 ? { kind: "session", id: "s", scopes: ["client"] } : { error: "forbidden: this request came through a proxy (pair this device to use the server remotely)" }), { status: sessionStatus })
    : new Response(JSON.stringify({ error: "forbidden: this request came through a proxy (pair this device to use the server remotely)" }), { status: 403 })));
  const { api } = await import("@/state/api");
  const { sessionEnded, sessionCheck } = await import("./session-ended");
  await api("/api/notifications", { background: true }).catch(() => {});
  await sessionCheck();
  return sessionEnded();
}

it("learns that the session ended when the server refuses a request and no longer knows this device", async () => {
  expect(await refusedWith(403)).toBe(true);
});

it("stays signed in when only one request was refused", async () => {
  expect(await refusedWith(200)).toBe(false);
});

it("leaves no list of connected apps in the browser once it ended, and keeps it until then", async () => {
  const kept = new Map([["omb-connected-apps", "{}"], ["omb-skin", "midnight"]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) });
  await refusedWith(200);
  expect([...kept.keys()]).toEqual(["omb-connected-apps", "omb-skin"]);
  await refusedWith(403);
  expect([...kept.keys()]).toEqual(["omb-skin"]);
});

it("asks nothing when a request was refused only for lacking the admin scope", async () => {
  const requests = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: "forbidden: this session lacks the admin scope" }), { status: 403 }));
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", requests);
  const { api } = await import("@/state/api");
  await api("/api/instances", { background: true }).catch(() => {});
  expect(requests.mock.calls.map(([path]) => path)).toEqual(["/api/instances"]);
});
