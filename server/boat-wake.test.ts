import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ARCHIVING_TAKE_BACK_MS, describeWakeMiss, waitForReady, wakeAnswerOf, wakeMissOf, type WaitForReadyDeps } from "./boat-wake.ts";

const BOX = "bx_23456789";
type Answer = { ok: boolean; status: number; body: any };
const box = (state: string): Answer => ({ ok: true, status: 200, body: { ok: true, sandbox: { id: BOX, state } } });

/** A provider that reads `states` in turn (the last one for ever after) and answers each resume with `resume`. */
function provider(states: string[], resume: (count: number) => Answer = () => ({ ok: false, status: 409, body: { ok: false, code: "resume_in_progress", message: "Already waking." } })) {
  const seen = { reads: 0, resumes: 0 };
  const deps: WaitForReadyDeps = {
    read: async (path) => {
      if (path.endsWith("/resume")) return resume(++seen.resumes);
      return box(states[Math.min(seen.reads++, states.length - 1)]!);
    },
    refusal: (status, body) => Object.assign(new Error(`refused ${status}`), { boatStatus: status, boatLimit: (body as any)?.reason ? { reason: (body as any).reason } : undefined }),
    fence: () => {},
  };
  return { deps, seen };
}

/** Runs the wait under fake time, moving the clock on until it ends. */
async function waited<T>(run: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  let done = false;
  const settled = run.then((value) => ({ value }), (error: unknown) => ({ error })).finally(() => { done = true; });
  while (!done) await vi.advanceTimersByTimeAsync(2_500);
  return settled;
}

describe("waiting for a cloud computer to wake, and what a wait that did not wake saw", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("takes back a computer that stays archiving with one resume, never more, and records what it saw", async () => {
    const { deps, seen } = provider(["archiving"]);
    const { value } = await waited(waitForReady(deps, BOX, 150_000));
    expect(value).toBeNull();
    expect(seen.resumes).toBe(1);
    const miss = wakeMissOf(BOX)!;
    expect(miss).toMatchObject({ state: "archiving", resumes: 1, takeBack: true, resume: { status: 409, code: "resume_in_progress" } });
    expect(miss.stateMs).toBeGreaterThanOrEqual(ARCHIVING_TAKE_BACK_MS);
    expect(describeWakeMiss(miss)).toMatch(/^the provider read it archiving for \d+ s; 1 resume sent \(one taken back while archiving\), the last answered 409 resume_in_progress$/);
  });

  it("sends no resume to a computer that finishes archiving in time, and wakes it once it reads archived", async () => {
    const { deps, seen } = provider(["archiving", "archiving", "archived", "idle"], () => ({ ok: true, status: 202, body: { ok: true } }));
    const { value } = await waited(waitForReady(deps, BOX, 150_000));
    expect(value).toMatchObject({ id: BOX, state: "idle" });
    expect(seen.resumes).toBe(1);
    // Ready: what an earlier wait saw no longer stands.
    expect(wakeMissOf(BOX)).toBeNull();
  });

  it("records that the provider accepted a resume, when the computer still did not come up", async () => {
    const { deps } = provider(["archived"], () => ({ ok: true, status: 202, body: { ok: true } }));
    expect((await waited(waitForReady(deps, BOX, 10_000))).value).toBeNull();
    expect(wakeMissOf(BOX)).toMatchObject({ state: "archived", accepted: true, resume: { status: 202 } });
  });

  it("never ends the wait on the take-back's own refusal", async () => {
    const { deps } = provider(["archiving"], () => ({ ok: false, status: 400, body: { ok: false, code: "invalid_state" } }));
    const { value, error } = await waited(waitForReady(deps, BOX, 90_000));
    expect(error).toBeUndefined();
    expect(value).toBeNull();
    expect(wakeMissOf(BOX)).toMatchObject({ resumes: 1, resume: { status: 400, code: "invalid_state" } });
  });

  it("ends on a resume the relay refuses by a plan limit, as before, with the limit recorded", async () => {
    const { deps } = provider(["archived"], () => ({ ok: false, status: 429, body: { ok: false, code: "limit_reached", reason: "hours_used" } }));
    const { error } = await waited(waitForReady(deps, BOX, 90_000));
    expect(error).toMatchObject({ boatStatus: 429 });
    expect(wakeMissOf(BOX)).toMatchObject({ state: "archived", resumes: 1, error: { status: 429, reason: "hours_used" } });
    expect(describeWakeMiss(wakeMissOf(BOX))).toContain("the wait ended on 429 limit_reached hours_used");
  });

  it("records the relay's own answer that the computer cannot wake as it is", async () => {
    const { deps } = provider(["archived"], () => ({ ok: false, status: 409, body: { ok: false, error: { code: "resume_failed", message: "No machine fits.", retryable: false, cannotWake: { since: "2026-12-16T13:05:00Z" } } } }));
    await waited(waitForReady(deps, BOX, 10_000));
    expect(wakeMissOf(BOX)).toMatchObject({ resume: { status: 409, code: "resume_failed", cannotWake: true } });
    expect(wakeMissOf(BOX, Date.now() + 1)).toBeNull();
  });

  it("takes back in a wait shorter than a minute by its last read but one, and at once when the relay says it has been stopping for long", async () => {
    const short = provider(["archiving"]);
    await waited(waitForReady(short.deps, BOX, 30_000));
    expect(short.seen.resumes).toBe(1);

    const since = new Date(Date.now() - 60 * 60_000).toISOString();
    const relay = provider(["archiving"]);
    const read = relay.deps.read;
    relay.deps.read = async (path, init) => {
      const answer = await read(path, init);
      return path.endsWith("/resume") ? answer : { ...answer, body: { ...answer.body, sandbox: { ...answer.body.sandbox, stateSince: since } } };
    };
    await waited(waitForReady(relay.deps, BOX, 10_000));
    expect(relay.seen.resumes).toBe(1);
    expect(wakeMissOf(BOX)).toMatchObject({ takeBack: true, stateSince: Date.parse(since) });
    expect(wakeMissOf(BOX)!.stateMs).toBeGreaterThanOrEqual(60 * 60_000);
  });

  it("sends no resume once the wait is no longer wanted, and counts a resume that got no answer", async () => {
    const stop = new AbortController();
    const { deps, seen } = provider(["archiving"]);
    const cancelled = waited(waitForReady({ ...deps, signal: stop.signal }, BOX, 150_000));
    await vi.advanceTimersByTimeAsync(30_000);
    stop.abort();
    expect((await cancelled).value).toBeNull();
    expect(seen.resumes).toBe(0);

    const lost: WaitForReadyDeps = { ...provider(["archived"]).deps, read: async (path) => { if (path.endsWith("/resume")) throw new TypeError("fetch failed"); return box("archived"); } };
    const { error } = await waited(waitForReady(lost, BOX, 10_000));
    expect(error).toBeInstanceOf(TypeError);
    expect(wakeMissOf(BOX)).toMatchObject({ resumes: 1, resume: {}, error: { message: "fetch failed" } });
  });

  it("reads the relay's code, its limit's reason and its retryable mark from either shape of answer", () => {
    expect(wakeAnswerOf(429, { ok: false, code: "limit_reached", reason: "hours_used" })).toEqual({ status: 429, code: "limit_reached", reason: "hours_used" });
    expect(wakeAnswerOf(409, { error: { code: "resume_failed", retryable: false } })).toEqual({ status: 409, code: "resume_failed", cannotWake: true });
    expect(wakeAnswerOf(502, { ok: false, error: "upstream_unavailable" })).toEqual({ status: 502, code: "upstream_unavailable" });
    expect(wakeAnswerOf(500, "<html>")).toEqual({ status: 500 });
    expect(describeWakeMiss(null)).toMatch(/not found/);
  });
});
