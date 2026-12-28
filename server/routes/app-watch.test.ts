import { expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createAppWatchRoutes } from "./app-watch.ts";
import { PASS, type RouteContext } from "./table.ts";

const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const GUEST = { kind: "session", scopes: ["client"], session: { id: "s1", role: "guest" } } as unknown as RequestAuth;

async function ask(path: string, { method = "POST", auth = OWNER, off = false } = {}) {
  const stopFollowing = vi.fn(), sent: { status?: number; body?: unknown } = {};
  const answer = await createAppWatchRoutes({ watch: () => (off ? null : { stopFollowing }) })({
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
