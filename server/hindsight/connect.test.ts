import { afterEach, describe, expect, it, vi } from "vitest";

import type { HindsightKeyCheck } from "./hindsight.ts";
import { connectHostName, HindsightConnect } from "./connect.ts";

const KEY = "hsk_test_0123456789abcdefghij";
const OK: HindsightKeyCheck = { ok: true };
const flows: HindsightConnect[] = [];

function make(check: (key: string) => Promise<HindsightKeyCheck> = async () => OK, extra: ConstructorParameters<typeof HindsightConnect>[0] = {}) {
  const connect = new HindsightConnect({ check, hostname: () => "mymac", ...extra });
  flows.push(connect);
  return connect;
}

async function begin(connect: HindsightConnect) {
  const { url } = await connect.start();
  const page = new URL(url);
  return { page, base: `http://127.0.0.1:${page.searchParams.get("port")}`, state: page.searchParams.get("state")! };
}

const callback = (base: string, params: Record<string, string>, init?: RequestInit) =>
  fetch(`${base}/callback?${new URLSearchParams(params)}`, init);

afterEach(() => {
  for (const connect of flows.splice(0)) connect.cancel();
  vi.useRealTimers();
});

describe("the page it opens", () => {
  it("is Hindsight Cloud's connect page with this computer's port, a random state, the mausbot source and the host", async () => {
    const { page } = await begin(make());
    expect(`${page.origin}${page.pathname}`).toBe("https://ui.hindsight.ai/connect/desktop");
    expect(Number(page.searchParams.get("port"))).toBeGreaterThan(0);
    expect(page.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(page.searchParams.get("source")).toBe("mausbot");
    expect(page.searchParams.get("host")).toBe("mymac");
  });

  it("uses a new state and port for every attempt, and leaves the host out when the computer has no name", async () => {
    const connect = make(async () => OK, { hostname: () => "" });
    const first = await begin(connect);
    const second = await begin(connect);
    expect(second.state).not.toBe(first.state);
    expect(second.page.searchParams.has("host")).toBe(false);
  });

  it("names the computer with plain name characters only", () => {
    expect(connectHostName("Maya's MacBook Pro.local")).toBe("Maya-s-MacBook-Pro");
    expect(connectHostName("a".repeat(100))).toHaveLength(64);
    expect(connectHostName("???")).toBe("");
  });
});

describe("the callback", () => {
  it("listens on this computer only", async () => {
    const connect = make();
    const { base } = await begin(connect);
    expect(base.startsWith("http://127.0.0.1:")).toBe(true);
    const { createConnection } = await import("node:net");
    const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(base).port) });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.destroy();
    // The listener's own address, not the client's: a listener on 0.0.0.0 would also be reached through 127.0.0.1.
    const listener = (connect as unknown as { flow: { server: { address(): { address: string } } } }).flow.server;
    expect(listener.address().address).toBe("127.0.0.1");
  });

  it("closes the listener of a start that another start or a cancel overtook", async () => {
    const connect = make();
    const first = connect.start();
    const second = connect.start();
    await expect(first).rejects.toThrow("restarted or cancelled");
    const url = new URL((await second).url);
    expect(connect.status()).toEqual({ state: "waiting" });
    const open = await callback(`http://127.0.0.1:${url.searchParams.get("port")}`, { state: url.searchParams.get("state")!, key: KEY });
    expect(open.status).toBe(200);
    const cancelled = connect.start();
    connect.cancel();
    await expect(cancelled).rejects.toThrow("restarted or cancelled");
    expect(connect.status()).toEqual({ state: "idle" });
  });

  it("checks the key it is given with Hindsight and keeps it once, only after the check passes", async () => {
    const check = vi.fn(async (_key: string) => OK);
    const connect = make(check);
    const { base, state } = await begin(connect);
    expect(connect.status()).toEqual({ state: "waiting" });
    const answer = await callback(base, { state, key: KEY });
    expect(answer.status).toBe(200);
    expect(await answer.text()).not.toContain(KEY);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(check).toHaveBeenCalledExactlyOnceWith(KEY);
    expect(connect.status()).toEqual({ state: "ready" });
    expect(connect.claim()).toBe(KEY);
    expect(connect.claim()).toBeNull();
    expect(connect.status()).toEqual({ state: "idle" });
  });

  it("stops listening once the key arrived", async () => {
    const connect = make();
    const { base, state } = await begin(connect);
    await callback(base, { state, key: KEY });
    await expect(callback(base, { state, key: KEY })).rejects.toThrow();
  });

  it("ignores a request with the wrong state, and the attempt carries on", async () => {
    const check = vi.fn(async (_key: string) => OK);
    const connect = make(check);
    const { base, state } = await begin(connect);
    for (const wrong of ["", "x", `${state}x`, state.slice(1)]) {
      const answer = await callback(base, { state: wrong, key: KEY });
      expect(answer.status).toBe(400);
    }
    expect((await fetch(`${base}/callback?key=${KEY}`)).status).toBe(400);
    expect(check).not.toHaveBeenCalled();
    expect(connect.status()).toEqual({ state: "waiting" });
    expect((await callback(base, { state, key: KEY })).status).toBe(200);
    expect(connect.claim()).toBe(KEY);
  });

  it("answers nothing but GET /callback", async () => {
    const connect = make();
    const { base, state } = await begin(connect);
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/other?state=${state}&key=${KEY}`)).status).toBe(404);
    const post = await callback(base, { state, key: KEY }, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    expect(connect.status()).toEqual({ state: "waiting" });
  });

  it("says no key came when there is none, or one that cannot be a key", async () => {
    const check = vi.fn(async (_key: string) => OK);
    const connect = make(check);
    const { base, state } = await begin(connect);
    expect((await callback(base, { state })).status).toBe(400);
    expect((await callback(base, { state, key: "has space" })).status).toBe(400);
    expect((await callback(base, { state, key: "k".repeat(600) })).status).toBe(400);
    expect(check).not.toHaveBeenCalled();
    expect(connect.status()).toEqual({ state: "waiting" });
  });

  it.each(["rejected", "unreachable", "unexpected"] as const)("fails with %s when Hindsight does not accept the key, and keeps nothing", async (reason) => {
    const connect = make(async () => ({ ok: false, reason, message: "no" }));
    const { base, state } = await begin(connect);
    const answer = await callback(base, { state, key: KEY });
    expect(answer.status).toBe(400);
    expect(await answer.text()).not.toContain(KEY);
    expect(connect.status()).toEqual({ state: "failed", reason });
    expect(connect.claim()).toBeNull();
  });

  it("fails rather than keeps a key when the check itself throws", async () => {
    const connect = make(async () => { throw new Error("boom"); });
    const { base, state } = await begin(connect);
    await callback(base, { state, key: KEY });
    expect(connect.status()).toEqual({ state: "failed", reason: "unexpected" });
    expect(connect.claim()).toBeNull();
  });

  it("uses the state once: a second request while the first is being checked is turned away", async () => {
    let finish!: (check: HindsightKeyCheck) => void;
    const check = vi.fn(() => new Promise<HindsightKeyCheck>((resolve) => { finish = resolve; }));
    const connect = make(check);
    const { base, state } = await begin(connect);
    const first = callback(base, { state, key: KEY });
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect((await callback(base, { state, key: "hsk_other_0123456789abcdefg" })).status).toBe(400);
    finish(OK);
    expect((await first).status).toBe(200);
    expect(check).toHaveBeenCalledTimes(1);
    expect(connect.claim()).toBe(KEY);
  });
});

describe("ending an attempt", () => {
  it("cancel closes the listener and forgets the state", async () => {
    const connect = make();
    const { base, state } = await begin(connect);
    connect.cancel();
    expect(connect.status()).toEqual({ state: "idle" });
    await expect(callback(base, { state, key: KEY })).rejects.toThrow();
  });

  it("starting again retires the earlier attempt", async () => {
    const connect = make();
    const first = await begin(connect);
    const second = await begin(connect);
    await expect(callback(first.base, { state: first.state, key: KEY })).rejects.toThrow();
    expect((await callback(second.base, { state: second.state, key: KEY })).status).toBe(200);
  });

  it("cancelling while the key is being checked keeps nothing", async () => {
    let finish!: (check: HindsightKeyCheck) => void;
    const connect = make(() => new Promise<HindsightKeyCheck>((resolve) => { finish = resolve; }));
    const { base, state } = await begin(connect);
    const pending = callback(base, { state, key: KEY });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    connect.cancel();
    finish(OK);
    expect((await pending).status).toBe(410);
    expect(connect.claim()).toBeNull();
    expect(connect.status()).toEqual({ state: "idle" });
  });

  it("runs out after its lifetime", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const connect = make(async () => OK, { lifetimeMs: 600_000 });
    const { base, state } = await begin(connect);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(connect.status()).toEqual({ state: "failed", reason: "expired" });
    vi.useRealTimers();
    await expect(callback(base, { state, key: KEY })).rejects.toThrow();
  });
});
