import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createTeamSlackHost, type TeamSlackHostDeps } from "./host/team-slack-host.ts";
import { createTeamSlackMessages, createTeamSlackReporter } from "./team-slack.ts";

type Answer = "ok" | "refused link" | "lost reply" | "cut reply" | "timeout" | { status: number; retryAfter?: number };
const SECOND = 1_000, MINUTE = 60_000, HOUR = 60 * MINUTE;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const runId = (n: number) => `6f0c1a2b-3c4d-4e5f-8a9b-${String(n).padStart(12, "0")}`;

/** The real host and reporter on a clock of their own, and an Admin that posts an answer once and calls a repeat done, as openmaus-cloud's does. */
async function setup(answer: (id: string, sinceStart: number) => Answer) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-slack-link-"));
  dirs.push(dataDir);
  let clock = 1_800_000_000_000, inFlight = 0, most = 0, start = clock;
  const timers: Array<{ at: number; run: () => void }> = [], asked: Array<{ id: string; at: number }> = [], posted: Array<{ id: string; at: number }> = [];
  const settled = async () => {
    for (let before = -1; before !== asked.length;) {
      before = asked.length;
      for (let i = 0; i < 10; i += 1) await new Promise((done) => setImmediate(done));
    }
  };
  const reporter = createTeamSlackReporter({ machineId: "m", adminOrigin: "https://admin.test", secret: "s", now: () => clock, fetchImpl: (async (_url: string, init: RequestInit) => {
    const { id } = JSON.parse(String(init.body)) as { id: string };
    const now = answer(id, clock - start);
    asked.push({ id, at: clock - start });
    most = Math.max(most, inFlight += 1);
    await new Promise((done) => setImmediate(done));
    inFlight -= 1;
    if (now === "refused link") throw new TypeError("fetch failed");
    if (now === "timeout") throw new DOMException("too slow", "TimeoutError");
    if (typeof now === "object") return new Response("{}", { status: now.status, headers: now.retryAfter ? { "retry-after": String(now.retryAfter) } : {} });
    const again = posted.some((one) => one.id === id);
    if (!again) posted.push({ id, at: clock - start });
    if (now === "lost reply") throw new TypeError("terminated");
    if (now === "cut reply") return new Response(new ReadableStream({ pull: (stream) => stream.error(new TypeError("terminated")) }));
    return Response.json({ ok: true, ...(again ? { done: true } : {}) });
  }) as typeof fetch });
  const messages = createTeamSlackMessages({ dataDir, now: () => clock });
  let changed: (change: { type: "message"; threadId: string }) => void = () => {};
  const store = {
    bots: [], bot: () => ({ id: "b" }), taskByThread: (_bot: string, threadId: string) => ({ threadId }),
    activePath: (threadId: string) => [{ id: "u", at: 1, role: "user", kind: "text", text: "q", sendId: threadId, requestPending: false }, { id: "a", at: 2, role: "bot", kind: "text", text: `answer ${threadId}`, turnTerminal: true }],
    onChange: (listener: typeof changed) => { changed = listener; },
  };
  createTeamSlackHost({
    cloudHome: { team: undefined, machineId: "m", adminOrigin: "https://admin.test", publicOrigin: "https://home.test", bootstrapSecret: "s" }, dataDir, messages, store, reporter,
    owner: () => null, busy: () => false, handedOn: () => false, now: () => clock,
    setTimer: (run: () => void, ms: number) => { timers.push({ at: clock + ms, run }); return {}; },
  } as unknown as TeamSlackHostDeps);
  const until = async (at: number) => {
    for (;;) {
      await settled();
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0]!.at > start + at) break;
      const next = timers.shift()!;
      clock = Math.max(clock, next.at);
      next.run();
    }
    clock = start + at;
  };
  await until(5 * SECOND);
  start = clock;
  return {
    asked, posted, messages, until, most: () => most,
    async answers(count: number, from = 0) {
      for (let n = from; n < from + count; n += 1) messages.put({ id: runId(n), person: "p_0123456789abcdefghijkl", botId: "b", botName: "Q", threadId: runId(n), audience: "team", at: clock, state: "running", told: "running" });
      for (let n = from; n < from + count; n += 1) changed({ type: "message", threadId: runId(n) });
      await settled();
    },
  };
}

describe("a Slack answer whose way to the Admin breaks", () => {
  it.each([10, 30, 60, 90, 180, 300, 600])("goes out within half a minute after an outage of %i seconds", async (seconds) => {
    const h = await setup((_id, at) => at < seconds * SECOND ? "refused link" : "ok");
    await h.answers(1);
    await h.until(seconds * SECOND + 30 * SECOND);
    expect(h.posted).toHaveLength(1);
  });

  it.each(["lost reply" as const, "cut reply" as const])("goes out once when the link drops after the Admin took it: %s", async (fault) => {
    const h = await setup((_id, at) => at < 5 * SECOND ? fault : "ok");
    await h.answers(3);
    await h.until(HOUR);
    expect(h.posted.map((one) => one.id)).toEqual([runId(0), runId(1), runId(2)]);
    expect(h.asked.length).toBeGreaterThan(3);
    expect(h.asked.at(-1)!.at, "nothing is asked again once the Admin answered").toBeLessThan(MINUTE);
  });

  it("asks with one report at a time while many wait, and sends them one after another once the link is back", async () => {
    const h = await setup((_id, at) => at < 5 * MINUTE ? "refused link" : "ok");
    await h.answers(40);
    const first = h.asked.length;
    await h.until(5 * MINUTE - 1);
    expect(h.asked.length - first).toBeLessThanOrEqual(14);
    await h.until(6 * MINUTE);
    expect(h.posted).toHaveLength(40);
    expect(new Set(h.posted.map((one) => one.id)).size).toBe(40);
    const back = await setup((_id, at) => at < MINUTE ? "refused link" : "ok");
    for (let n = 0; n < 40; n += 1) await back.answers(1, n);
    await back.until(2 * MINUTE);
    expect(back.posted).toHaveLength(40);
    expect(back.most(), "requests under way together").toBe(1);
  });

  it("asks with one report at a time through the ten-minute look too", async () => {
    const h = await setup((_id, at) => at < 25 * MINUTE ? "refused link" : "ok");
    for (let n = 0; n < 5; n += 1) await h.answers(1, n);
    await h.until(HOUR);
    expect(h.posted).toHaveLength(5);
    expect(h.most(), "requests under way together").toBe(1);
  });

  it("keeps backing off on a link that carries some answers and loses others", async () => {
    const h = await setup((id) => id === runId(0) ? "refused link" : "ok");
    await h.answers(1);
    for (let n = 1; n <= 60; n += 1) { await h.until(n * MINUTE); await h.answers(1, n); }
    expect(h.posted).toHaveLength(60);
    const lost = h.asked.filter((one) => one.id === runId(0)).map((one) => one.at);
    expect(lost.filter((at) => at > 20 * MINUTE).length, "tries in the last 40 minutes, with the ten-minute look").toBeLessThanOrEqual(12);
  });

  it("waits as long as the answer's Retry-After asks, with every report", async () => {
    const h = await setup((_id, at) => at < 90 * SECOND ? { status: 429, retryAfter: 90 } : "ok");
    await h.answers(1);
    await h.answers(5, 1);
    await h.until(90 * SECOND - 1);
    expect(h.asked).toHaveLength(1);
    await h.until(2 * MINUTE);
    expect(h.posted).toHaveLength(6);
  });

  it("waits as long as Retry-After asks when the run's state changed under the request", async () => {
    const h = await setup((id, at) => {
      if (at >= 90 * SECOND) return "ok";
      h.messages.patch(id, { state: "stopped" });
      return { status: 429, retryAfter: 90 };
    });
    await h.answers(1);
    await h.until(90 * SECOND - 1);
    expect(h.asked).toHaveLength(1);
    await h.until(2 * MINUTE);
    expect(h.posted).toHaveLength(1);
  });

  it.each([["timeout" as const], [{ status: 503 }], [{ status: 429 }]])("keeps the long steps after %j", async (fault) => {
    const h = await setup(() => fault);
    await h.answers(1);
    await h.until(5 * MINUTE);
    expect(h.asked.map((one) => one.at / SECOND)).toEqual([0, 5, 20, 80]);
  });

  it("takes the first of the long steps when the Admin answers 503 on its way back", async () => {
    const h = await setup((_id, at) => at < 30 * SECOND ? "refused link" : at < 31 * SECOND ? { status: 503 } : "ok");
    await h.answers(1);
    await h.until(35 * SECOND);
    expect(h.posted).toHaveLength(1);
  });

  it("asks seldom while the Admin stays away and gives up after six hours", async () => {
    const h = await setup(() => "refused link");
    await h.answers(1);
    await h.until(HOUR);
    const hour = h.asked.length;
    expect(hour).toBeLessThanOrEqual(50);
    await h.until(2 * HOUR);
    expect(h.asked.length - hour, "an hour later on").toBeLessThanOrEqual(18);
    await h.until(7 * HOUR);
    const given = h.asked.length;
    await h.until(24 * HOUR);
    expect(h.asked).toHaveLength(given);
  });
});
