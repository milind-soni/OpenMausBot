import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ids = vi.hoisted(() => new Map<string, string>());
vi.mock("../boat.ts", () => ({ boatIdOf: (owner: string) => ids.get(owner) ?? null, readyBoat: async () => null, boatFetch: async () => new Response("{}"), assertBoatNotDeleting: () => {} }));

const { createCloudComputerLifecycle, LIFETIME_SECONDS, RENEW_WITHIN_MS } = await import("./cloud-computer-lifecycle.ts");
type Deps = Parameters<typeof createCloudComputerLifecycle>[0];

const HOUR = 60 * 60_000;
const BOX = "bx_23456789", ASLEEP = { id: BOX, state: "archived" };
const STUCK = { boxId: BOX, began: 0, at: Number.MAX_SAFE_INTEGER, state: "archiving", stateMs: 150_000, resumes: 1, takeBack: true as const, resume: { status: 409, code: "resume_in_progress" } };

describe("the one owner of a cloud computer's wakes and lifetime", () => {
  let at: number, file: string, logs: string[], renewed: string[];
  let answer: () => Response | Promise<Response>;
  const make = (over: Partial<Deps> = {}) => createCloudComputerLifecycle({ cfg: () => ({}) as never, log: (line) => logs.push(line), file, now: () => at,
    renew: async (boxId) => { renewed.push(boxId); return answer(); }, deadline: () => null, ...over });
  beforeEach(() => {
    at = Date.parse("2026-12-16T05:00:00Z"); logs = []; renewed = []; ids.clear(); ids.set("bot-a", BOX);
    file = join(mkdtempSync(join(tmpdir(), "omb-lifecycle-")), "cloud-computer-lifecycle.json");
    answer = () => new Response(JSON.stringify({ ok: true, box: { id: BOX } }), { status: 200 });
  });

  it("says why a computer did not wake, keeps each such wait across a restart, and forgets them once it wakes", async () => {
    const first = make({ ready: async () => null, missOf: () => STUCK });
    const missed = await first.wake("bot-a", ASLEEP, 150_000);
    expect(missed).toMatchObject({ ok: false, verdict: { reason: "still_stopping", retry: "later", newComputerHelps: false } });
    expect(!missed.ok && missed.detail).toMatch(/^still_stopping \(retry later\): the provider read it archiving for 150 s; 1 resume sent \(one taken back while archiving\)/);
    at += HOUR;
    await first.wake("bot-a", ASLEEP, 150_000);

    const restarted = make({ ready: async () => ({ id: BOX, state: "idle" }) });
    expect(restarted.misses(BOX).map((miss) => miss.reason)).toEqual(["still_stopping", "still_stopping"]);
    expect(await restarted.wake("bot-a", ASLEEP, 150_000)).toMatchObject({ ok: true, woke: true });
    expect(restarted.misses(BOX)).toEqual([]);
    expect(restarted.record(BOX)?.startedAt).toBe(at);
  });

  it("keeps no record of a wait its run cut short, which did not see whether the computer would have woken", async () => {
    for (const ending of [async () => null, async () => { throw new TypeError("fetch failed"); }]) {
      const stop = new AbortController();
      const lifecycle = make({ ready: async () => { stop.abort(); return ending(); }, missOf: () => STUCK });
      expect(await lifecycle.wake("bot-a", ASLEEP, 150_000, stop.signal)).toMatchObject({ ok: false });
      expect(lifecycle.misses(BOX)).toEqual([]);
      expect(await lifecycle.wake("bot-a", ASLEEP, 150_000, new AbortController().signal)).toMatchObject({ ok: false });
      expect(lifecycle.misses(BOX)).toHaveLength(1);
      lifecycle.forget(BOX);
    }
  });

  it("reads a refusal's typed reason from the error, from a relay that sends one and from one that does not", async () => {
    const refusal = (body: Record<string, unknown>) => Object.assign(new Error("refused"), { boatStatus: 429, wakeAnswer: { status: 429, ...body } });
    const typed = make({ ready: async () => { throw refusal({ code: "limit_reached", wake: { reason: "plan_hours", retry: "later", newComputerHelps: false, retryAt: "2027-01-01T00:00:00.000Z" } }); } });
    expect(await typed.wake("bot-a", ASLEEP, 1)).toMatchObject({ ok: false, verdict: { reason: "plan_hours", retryAt: "2027-01-01T00:00:00.000Z" }, error: expect.any(Error) });
    const older = make({ ready: async () => { throw refusal({ code: "limit_reached", reason: "hours_used" }); } });
    expect(await older.wake("bot-a", ASLEEP, 1)).toMatchObject({ ok: false, verdict: { reason: "plan_hours" } });
    const held = make({ ready: async () => null, missOf: () => ({ ...STUCK, stateSince: 1_000, resume: { status: 409, code: "resume_in_progress", wake: { reason: "waking", retry: "soon", newComputerHelps: false, replace: "hold" } } }) });
    await held.wake("bot-a", ASLEEP, 1);
    expect(held.misses(BOX).at(-1)).toMatchObject({ reason: "still_stopping", stateSince: 1_000, hold: true });
    const taken = make({ ready: async () => null, missOf: () => ({ ...STUCK, accepted: true, resume: { status: 202 } }) });
    await taken.wake("bot-a", ASLEEP, 1);
    expect(taken.misses(BOX).at(-1)).toMatchObject({ resumed: true });
    const unreachable = make({ ready: async () => { throw new TypeError("fetch failed"); } });
    expect(await unreachable.wake("bot-a", ASLEEP, 1)).toMatchObject({ ok: false, verdict: { reason: "provider_unavailable" }, detail: expect.stringContaining("fetch failed") });
  });

  it("renews a used computer's lifetime once its deadline, counted from its last start, is near, without the provider's own deadline", async () => {
    const lifecycle = make();
    lifecycle.started("bot-a", BOX);
    at += LIFETIME_SECONDS * 1000 - RENEW_WITHIN_MS - 60_000;
    await lifecycle.used("bot-a");
    expect(renewed).toEqual([]);
    at += 120_000;
    await lifecycle.used("bot-a");
    expect(renewed).toEqual([BOX]);
    expect(lifecycle.record(BOX)?.startedAt).toBe(at);
    expect(logs).toEqual(["cloud computer bot-a: its lifetime was renewed for 8 hours"]);
    // Renewed: nothing more until it nears its new deadline.
    at += HOUR;
    await lifecycle.used("bot-a");
    expect(renewed).toHaveLength(1);
  });

  it("uses the provider's own deadline when a read gave it, and counts a computer it has no start for from when it saw it", async () => {
    let deadline: number | null = null;
    const lifecycle = make({ deadline: () => deadline });
    await lifecycle.used("bot-a");
    expect(lifecycle.record(BOX)?.firstSeen).toBe(at);
    deadline = at + HOUR;
    await lifecycle.used("bot-a");
    expect(renewed).toEqual([BOX]);
  });

  it("keeps a computer's waits that did not wake across a renewal, clears them once it is found up, and sends nothing to one being deleted", async () => {
    const stuck = make({ ready: async () => null, missOf: () => STUCK });
    stuck.started("bot-a", BOX);
    await stuck.wake("bot-a", ASLEEP, 1);
    at += 7 * HOUR;
    await stuck.used("bot-a");
    expect(renewed).toEqual([BOX]);
    expect(stuck.misses(BOX)).toHaveLength(1);
    const startedAt = stuck.record(BOX)?.startedAt;
    const up = make({ ready: async () => ({ id: BOX, state: "idle" }) });
    expect(await up.wake("bot-a", { id: BOX, state: "idle" }, 1)).toMatchObject({ ok: true, woke: false });
    expect(up.misses(BOX)).toEqual([]);
    expect(up.record(BOX)?.startedAt).toBe(startedAt);

    const fenced = make({ fence: () => { throw new Error("this cloud computer is being deleted"); } });
    fenced.started("bot-a", BOX);
    at += 7 * HOUR;
    await fenced.used("bot-a");
    expect(renewed).toEqual([BOX]);
  });

  it("replaces, end to end, a computer whose provider answers every resume that one is in progress and leaves it archiving", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { waitForReady } = await import("../boat-wake.ts");
      const { shouldReplace } = await import("../boat-wake-heal.ts");
      const relay = { fence: () => {}, refusal: (status: number) => new Error(`refused ${status}`),
        read: async (path: string) => path.endsWith("/resume")
          ? { ok: false, status: 409, body: { ok: false, code: "resume_in_progress", wake: { reason: "waking", retry: "soon", newComputerHelps: false } } }
          : { ok: true, status: 200, body: { ok: true, sandbox: { id: BOX, state: "archiving" } } } };
      const lifecycle = make({ now: () => Date.now(), ready: async () => {
        const waiting = waitForReady(relay, BOX, 10_000);
        for (let step = 0; step < 6; step++) await vi.advanceTimersByTimeAsync(2_500);
        return waiting;
      } });
      for (const gap of [0, 30, 40]) {
        vi.setSystemTime(Date.now() + gap * 60_000);
        await lifecycle.wake("bot-a", { id: BOX, state: "archiving" }, 10_000);
      }
      expect(lifecycle.misses(BOX).map((miss) => miss.reason)).toEqual(["still_stopping", "still_stopping", "still_stopping"]);
      expect(shouldReplace(lifecycle.misses(BOX), [], Date.now())).toMatchObject({ replace: true });
    } finally { vi.useRealTimers(); }
  });

  it("replaces, end to end, a computer whose provider accepts every resume and leaves it archiving; never one another wake reached between waits", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { waitForReady } = await import("../boat-wake.ts");
      const { shouldReplace } = await import("../boat-wake-heal.ts");
      const since = new Date(Date.now() - 10 * 60_000).toISOString();
      let resumedAt: string | undefined;
      const relay = { fence: () => {}, refusal: (status: number) => new Error(`refused ${status}`),
        read: async (path: string) => {
          if (path.endsWith("/resume")) { resumedAt = new Date().toISOString(); return { ok: true, status: 202, body: { ok: true } }; }
          return { ok: true, status: 200, body: { ok: true, sandbox: { id: BOX, state: "archiving", stateSince: since, ...(resumedAt ? { resumedAt } : {}) } } };
        } };
      at = Date.now();
      const lifecycle = make({ now: () => Date.now(), ready: async () => {
        const waiting = waitForReady(relay, BOX, 10_000);
        for (let step = 0; step < 6; step++) await vi.advanceTimersByTimeAsync(2_500);
        return waiting;
      } });
      for (const gap of [0, 30, 40]) {
        vi.setSystemTime(Date.now() + gap * 60_000);
        expect(await lifecycle.wake("bot-a", { id: BOX, state: "archiving" }, 10_000)).toMatchObject({ ok: false, verdict: { reason: "still_stopping" } });
      }
      const misses = lifecycle.misses(BOX);
      expect(misses.map((miss) => [miss.reason, miss.resumed, miss.resumedBetween])).toEqual([["still_stopping", true, undefined], ["still_stopping", true, undefined], ["still_stopping", true, undefined]]);
      expect(shouldReplace(misses, [], Date.now())).toMatchObject({ replace: true });

      // Another wake (a person's panel, say) accepted between two waits: the run starts again there.
      const other = make({ file: `${file}.other`, now: () => Date.now(), ready: async () => {
        const waiting = waitForReady(relay, BOX, 10_000);
        for (let step = 0; step < 6; step++) await vi.advanceTimersByTimeAsync(2_500);
        return waiting;
      } });
      await other.wake("bot-a", { id: BOX, state: "archiving" }, 10_000);
      vi.setSystemTime(Date.now() + 30 * 60_000);
      resumedAt = new Date(Date.now() - 60_000).toISOString();
      await other.wake("bot-a", { id: BOX, state: "archiving" }, 10_000);
      expect(other.misses(BOX).at(-1)).toMatchObject({ resumedBetween: true });
    } finally { vi.useRealTimers(); }
  });

  it("works with the relay as deployed before renewals: one refusal, said once, and the computer is left as it was", async () => {
    answer = () => new Response(JSON.stringify({ ok: false, code: "invalid_name", message: "A computer name is 1 to 100 characters on one line." }), { status: 400 });
    const lifecycle = make();
    lifecycle.started("bot-a", BOX);
    at += 7 * HOUR;
    await lifecycle.used("bot-a");
    at += HOUR;
    await lifecycle.used("bot-a");
    expect(renewed).toEqual([BOX]);
    expect(logs).toEqual(["cloud computers: the relay does not renew a computer's lifetime yet; each stops by itself at its deadline and wakes at its next use"]);
  });

  it("tries a failed renewal again at most every ten minutes, and never throws", async () => {
    answer = () => { throw new Error("fetch failed"); };
    const lifecycle = make();
    lifecycle.started("bot-a", BOX);
    at += 7 * HOUR;
    await lifecycle.used("bot-a");
    at += 5 * 60_000;
    await lifecycle.used("bot-a");
    at += 5 * 60_000;
    await lifecycle.used("bot-a");
    expect(renewed).toHaveLength(2);
  });
});
