import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { brokerClient, type AppTriggerBroker } from "./app-trigger-broker.ts";
import { AppTriggerManager } from "./app-triggers.ts";

const MINUTE = 60_000;
type Poll = "refused link" | "no connection" | "cut answer" | "timeout" | { status: number } | { reply: "sent" | "lost" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).toReversed()) await clean(); vi.restoreAllMocks(); });

/** The real client and loop against a service that keeps an event until a poll's cursor has passed it. */
async function setup(poll: (sinceStart: number, polls: number) => Poll | "stop") {
  const directory = mkdtempSync(join(tmpdir(), "omb-trigger-link-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const start = 1_800_000_000_000;
  let clock = start, stopped!: () => void;
  const over = new Promise<void>((done) => { stopped = done; });
  const waits: number[] = [], polledAt: number[] = [], handed: number[] = [], runs = new Map<string, { id: string }>(), started: string[] = [];
  const never = (signal?: AbortSignal | null) => new Promise<never>((_done, fail) => signal?.addEventListener("abort", () => fail(signal.reason as Error), { once: true }));
  const client = brokerClient(() => ({ url: "https://broker.test", token: "fixture" }), (async (url: string, init: RequestInit) => {
    const after = Number(new URL(url).searchParams.get("after"));
    const now = poll(clock - start, polledAt.length);
    if (now === "stop") { stopped(); return never(init.signal); }
    polledAt.push(clock - start);
    if (now === "refused link") throw new TypeError("fetch failed");
    if (now === "no connection") throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error"), { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }) });
    if (now === "cut answer") return new Response(new ReadableStream({ pull: (stream) => stream.error(new TypeError("terminated")) }));
    if (now === "timeout") throw new DOMException("too slow", "TimeoutError");
    if ("status" in now) return new Response("{}", { status: now.status });
    const events = after < 1 ? [{ seq: 1, id: "event-1", kind: "message", triggerId: "remote-trigger", receivedAt: clock, event: { data: { text: "hi" } } }] : [];
    if (events.length) handed.push(clock - start);
    if (now.reply === "lost") throw new TypeError("terminated");
    return Response.json({ events, cursor: Math.max(after, events.length) });
  }) as typeof fetch);
  const broker: AppTriggerBroker = {
    ...client,
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote-trigger" }),
    setEnabled: async () => {}, remove: async () => {}, testEvent: async () => {},
    inventory: async () => ({ triggers: [{ triggerId: "remote-trigger", slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", connectedAccountId: "account", enabled: true, remote: { state: "enabled" }, dropped: {} }], unbound: [], limits: { plan: "desktop", eventsPerDay: 100 }, usage: { eventsToday: 0 } }),
  };
  const manager = new AppTriggerManager({
    file: join(directory, "triggers.json"), broker, now: () => clock, log: () => {},
    service: () => ({ available: true }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }),
    botState: () => "ready",
    runs: {
      enqueue: (input) => { const run = { id: `run-${started.length + 1}` }; started.push(input.deliveryId); runs.set(input.deliveryId, run); return run; },
      merge: () => null, receipt: (_trigger, event) => runs.get(event) ?? null, pending: () => 0, cancelQueued: () => {},
    },
    sleep: async (ms) => { waits.push(ms); clock += ms; await new Promise((done) => setImmediate(done)); },
  });
  await manager.create({ botId: "bot", name: "Watch messages", prompt: "Summarize new messages", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
  cleanups.push(() => manager.stop());
  manager.start();
  await over;
  return { waits, polledAt, handed, started };
}

describe("app events after the link to their service drops", () => {
  it("looks again within 5 seconds for the first minute and then once a minute", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const h = await setup((at) => at < 30 * MINUTE ? "refused link" : "stop");
    const fresh = h.polledAt.filter((at) => at < MINUTE);
    expect(h.waits.slice(0, 3)).toEqual([2_000, 4_000, 5_000]);
    expect(Math.max(...h.waits.slice(0, fresh.length - 1))).toBe(5_000);
    expect(new Set(h.waits.slice(fresh.length + 1))).toEqual(new Set([MINUTE]));
    expect(h.polledAt.length, "polls in half an hour offline").toBeLessThanOrEqual(45);
  });

  it.each(["no connection" as const, "cut answer" as const])("looks again as soon after: %s", async (fault) => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const h = await setup((_at, polls) => polls < 5 ? fault : "stop");
    expect(h.waits).toEqual([2_000, 4_000, 5_000, 5_000, 5_000]);
  });

  it("looks again within 5 seconds when the link drops after the service had failed for minutes", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const h = await setup((_at, polls) => polls < 8 ? { status: 503 } : polls < 11 ? "refused link" : "stop");
    expect(h.waits.slice(7)).toEqual([MINUTE, 5_000, 5_000, 5_000]);
  });

  it("does not bring every install back in the same moment", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const early = await setup((_at, polls) => polls < 3 ? "refused link" : "stop");
    random.mockReturnValue(1);
    const late = await setup((_at, polls) => polls < 3 ? "refused link" : "stop");
    expect(early.waits).toEqual([1_500, 3_000, 3_750]);
    expect(late.waits).toEqual([2_000, 4_000, 5_000]);
  });

  it.each([["timeout" as const], [{ status: 503 }]])("keeps the growing waits after %j", async (fault) => {
    const h = await setup((_at, polls) => polls < 7 ? fault : "stop");
    expect(h.waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  });

  it("goes quiet on a link that cuts every poll it carries, and starts afresh after one that got through", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const h = await setup((_at, polls) => polls === 20 ? { reply: "sent" } : polls < 24 ? "refused link" : "stop");
    expect(h.waits.slice(16, 20)).toEqual([MINUTE, MINUTE, MINUTE, MINUTE]);
    expect(h.waits.slice(20)).toEqual([2_000, 4_000, 5_000]);
  });

  it("starts one run for an event whose delivery was cut off before it arrived, or before it was confirmed", async () => {
    const unread = await setup((_at, polls) => polls < 2 ? { reply: "lost" } : polls < 4 ? { reply: "sent" } : "stop");
    expect(unread.handed).toHaveLength(3);
    expect(unread.started).toEqual(["event-1"]);
    const unconfirmed = await setup((_at, polls) => polls === 0 || polls === 3 ? { reply: "sent" } : polls < 4 ? "refused link" : "stop");
    expect(unconfirmed.handed).toHaveLength(1);
    expect(unconfirmed.started).toEqual(["event-1"]);
  });
});
