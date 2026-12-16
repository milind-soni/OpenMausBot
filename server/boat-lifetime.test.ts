import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ ids: new Map<string, string>(), calls: [] as Array<{ path: string; body: unknown }>, answer: (): Response | Promise<Response> => new Response("{}", { status: 200 }) }));
vi.mock("./boat.ts", () => ({
  boatIdOf: (owner: string) => fake.ids.get(owner) ?? null,
  boatFetch: async (_cfg: unknown, path: string, init: RequestInit) => { fake.calls.push({ path, body: JSON.parse(String(init.body)) }); return fake.answer(); },
}));

const { createBoatLifetime, LIFETIME_SECONDS, RENEW_WITHIN_MS } = await import("./boat-lifetime.ts");
const { deadlineOf, noteDeadline } = await import("./boat-wake.ts");

const HOUR = 60 * 60_000;
const BOX = "bx_23456789";

describe("a used cloud computer's own lifetime", () => {
  let at: number, logs: string[];
  const lifetime = () => createBoatLifetime({ cfg: () => ({}) as never, log: (line) => logs.push(line), now: () => at });
  const stopsIn = (ms: number) => noteDeadline({ id: BOX, state: "running", archiveAfter: new Date(at + ms).toISOString() });
  beforeEach(() => {
    at = Date.parse("2026-12-16T12:00:00Z"); logs = []; fake.calls = []; fake.ids = new Map([["bot-a", BOX]]);
    fake.answer = () => new Response(JSON.stringify({ ok: true, box: { id: BOX, archiveAfter: new Date(at + 8 * HOUR).toISOString() } }), { status: 200 });
  });

  it("is left alone while the provider's own deadline is far off, or was never read", async () => {
    const renew = lifetime();
    noteDeadline({ id: BOX, archiveAfter: null });
    await renew.used("bot-a");
    stopsIn(RENEW_WITHIN_MS + 1);
    await renew.used("bot-a");
    expect(fake.calls).toEqual([]);
  });

  it("is renewed to eight hours from now once its deadline is near, and the new deadline is kept", async () => {
    const renew = lifetime();
    stopsIn(HOUR);
    await renew.used("bot-a");
    expect(fake.calls).toEqual([{ path: `/sandboxes/${BOX}`, body: { ttlSeconds: LIFETIME_SECONDS } }]);
    expect(deadlineOf(BOX)).toBe(at + 8 * HOUR);
    await renew.used("bot-a");
    expect(fake.calls).toHaveLength(1);
    expect(LIFETIME_SECONDS).toBe(8 * 60 * 60);
  });

  it("stops asking a relay that does not renew lifetimes, and says so once", async () => {
    fake.answer = () => new Response(JSON.stringify({ ok: false, code: "invalid_name", message: "A computer name is 1 to 100 characters on one line." }), { status: 400 });
    const renew = lifetime();
    stopsIn(HOUR);
    await renew.used("bot-a");
    at += 20 * 60_000;
    await renew.used("bot-a");
    expect(fake.calls).toHaveLength(1);
    expect(logs).toEqual(["cloud computers: the relay does not renew a computer's lifetime; each stops by itself eight hours after it was made or woken"]);
  });

  it("tries again at most every ten minutes after a renewal that failed, and only logs it", async () => {
    fake.answer = () => { throw new Error("fetch failed"); };
    const renew = lifetime();
    stopsIn(HOUR);
    await renew.used("bot-a");
    at += 5 * 60_000;
    await renew.used("bot-a");
    at += 5 * 60_000;
    fake.answer = () => new Response(JSON.stringify({ ok: false, error: { code: "trial_auto_stop_required" } }), { status: 400 });
    await renew.used("bot-a");
    expect(fake.calls).toHaveLength(2);
    expect(logs).toEqual(["cloud computer bot-a: its lifetime was not renewed: fetch failed", "cloud computer bot-a: its lifetime was not renewed (400 trial_auto_stop_required)"]);
  });
});
