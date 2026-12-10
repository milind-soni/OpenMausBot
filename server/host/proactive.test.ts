import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectorScopes } from "../../shared/connector-scopes.ts";
import type { AppConfig } from "../config.ts";
import { RoutineManager } from "../routines.ts";
import { Store } from "../store.ts";
import { createProactive, WATCH_NAME } from "./proactive.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Services = Record<string, { connected: boolean; accounts?: Array<{ id: string; status: string }> }>;

async function setup(options: { team?: boolean; driver?: string; configured?: () => boolean; cloud?: boolean; services?: Services; connectedServices?: () => Promise<Services>; writeDocument?: (document: unknown) => Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-proactive-"));
  dirs.push(dir);
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const chief = await store.createBot({ name: "Chief" });
  await store.setChiefOfStaff(chief.id);
  const reads: string[] = [];
  const accounts: Array<string | undefined> = [];
  const relay = async (_cfg: AppConfig, payload: never) => {
    const frame = payload as { method: string; params?: { arguments?: { tools?: Array<{ tool_slug: string; account?: string }> } } };
    if (frame.method === "tools/call") reads.push(frame.params!.arguments!.tools![0]!.tool_slug);
    if (frame.method === "tools/call") accounts.push(frame.params!.arguments!.tools![0]!.account);
    return { status: 200, bytes: new TextEncoder().encode("{}"), transportSessionId: "s" };
  };
  let routines: RoutineManager | null = null;
  const make = () => createProactive({
    store, cfg: {} as AppConfig, dataDir: dir, team: options.team ?? false, routines: () => routines,
    composio: { configured: options.configured ?? (() => true), connectedServices: options.connectedServices ?? (async () => options.services ?? { gmail: { connected: true }, googlecalendar: { connected: true } }), relayMcp: relay },
    registry: { get: () => ({ driverKind: options.driver ?? "claudeAgent", adapter: {} as never }) },
    mainThread: (botId) => store.bot(botId)?.threadId, threadBusy: () => false, notify: () => {}, engineName: () => "Claude", needsYou: () => [],
    hostTimeZone: () => "UTC", decide: () => {}, stale: () => false, release: () => {}, owned: () => {},
    ...(options.cloud !== undefined ? { cloud: options.cloud } : {}),
  });
  const proactive = make();
  routines = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "ready", createTask: () => ({ threadId: "t" }), startTurn: async () => {}, checks: proactive.checks, ...(options.writeDocument ? { writeDocument: options.writeDocument } : {}) });
  return { store, chief, proactive, make, reads, accounts, routines: () => routines! };
}

describe("the Chief's default watch", () => {
  it("is made once on a personal install, and never made again once it is deleted", async () => {
    const s = await setup();
    const watch = (await s.proactive.ensureWatch())!;
    expect(watch).toMatchObject({ name: WATCH_NAME, botId: s.chief.id, checks: ["calendar", "mail", "runs"], access: "read-and-draft", deliver: "brief", enabled: true });
    await expect(s.proactive.ensureWatch()).resolves.toBeNull();
    s.routines().remove(watch.id);
    await expect(s.make().ensureWatch()).resolves.toBeNull();
    expect(s.routines().listRoutines()).toEqual([]);
  });

  it("waits for connected apps: none on an install that cannot reach them, and made within a minute once it can", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    const s = await setup({ configured: () => configured });
    await expect(s.proactive.ensureWatch()).resolves.toBeNull();
    s.proactive.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.routines().listRoutines()).toEqual([]);
    configured = true;
    await vi.advanceTimersByTimeAsync(60_000);
    await s.proactive.stop();
    expect(s.routines().listRoutines().map((routine) => routine.name)).toEqual([WATCH_NAME]);
  });

  it("is never made on a hosted team workspace or a Team Cloud", async () => {
    const s = await setup({ team: true });
    await expect(s.proactive.ensureWatch()).resolves.toBeNull();
    expect(s.routines().listRoutines()).toEqual([]);
  });

  it("is not made twice when one arrived with the Chief", async () => {
    const s = await setup();
    await s.routines().create({ name: "Moved watch", prompt: "Watch.", botId: s.chief.id, schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + 60_000 },
      checks: ["mail"], access: "read-and-draft", deliver: "brief" });
    const watch = (await s.proactive.ensureWatch())!;
    expect(watch.name).toBe("Moved watch");
    expect(s.routines().listRoutines()).toHaveLength(1);
  });
});

describe("the watch's checks", () => {
  it("read nothing from an app the Chief may not use", async () => {
    const s = await setup();
    const watch = (await s.proactive.ensureWatch())!;
    s.store.patchBot(s.chief.id, { connectorScopes: { apps: { googlecalendar: "read" } } });
    await s.proactive.checks.check(watch, { manual: true });
    expect(s.reads.some((slug) => slug.startsWith("GMAIL_"))).toBe(false);
    s.store.patchBot(s.chief.id, { composio: false, connectorScopes: undefined });
    s.reads.length = 0;
    await s.proactive.checks.check(watch, { manual: true });
    expect(s.reads).toEqual([]);
  });

  it("read the newest active account of an app with several, and name no account for an app with one", async () => {
    const s = await setup({ services: {
      gmail: { connected: true, accounts: [{ id: "ca_expired", status: "EXPIRED" }, { id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] },
      googlecalendar: { connected: true, accounts: [{ id: "ca_cal", status: "ACTIVE" }] },
    } });
    const watch = (await s.proactive.ensureWatch())!;
    await s.proactive.checks.check(watch, { manual: true });
    const gmail = s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));
    expect(gmail.length).toBeGreaterThan(0);
    expect(new Set(gmail)).toEqual(new Set(["ca_newest"]));
    expect(s.reads.flatMap((slug, index) => (slug.startsWith("GOOGLECALENDAR_") ? [s.accounts[index]] : []))).not.toContain("ca_cal");
  });

  it("read only an account the bot's limit allows, and name it even for an app with one account", async () => {
    const s = await setup({ services: {
      gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_expired", status: "EXPIRED" }, { id: "ca_older", status: "ACTIVE" }] },
      googlecalendar: { connected: true, accounts: [{ id: "ca_cal", status: "ACTIVE" }] },
    } });
    const limited: ConnectorScopes = { apps: { gmail: "read", googlecalendar: "read" }, accounts: { gmail: ["ca_expired", "ca_older"], googlecalendar: ["ca_cal"] } };
    await s.store.patchBot(s.chief.id, { connectorScopes: limited });
    const watch1 = (await s.proactive.ensureWatch())!;
    await s.proactive.checks.check(watch1, { manual: true });
    const gmail = s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));
    expect(gmail.length).toBeGreaterThan(0);
    expect(new Set(gmail)).toEqual(new Set(["ca_older"]));
    const calendar = s.reads.flatMap((slug, index) => (slug.startsWith("GOOGLECALENDAR_") ? [s.accounts[index]] : []));
    expect(calendar.length).toBeGreaterThan(0);
    expect(new Set(calendar)).toEqual(new Set(["ca_cal"]));
  });

  it("never read as another account when none of the allowed accounts is active", async () => {
    const s = await setup({ services: { gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] }, googlecalendar: { connected: false } } });
    const limited: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["ca_gone"] } };
    await s.store.patchBot(s.chief.id, { connectorScopes: limited });
    const watch2 = (await s.proactive.ensureWatch())!;
    await s.proactive.checks.check(watch2, { manual: true });
    const gmail2 = s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));
    expect(gmail2.length).toBeGreaterThan(0);
    expect(new Set(gmail2)).toEqual(new Set(["ca_gone"]));
  });

  it("still name an allowed account when the account lookup fails", async () => {
    let calls = 0;
    const s = await setup({ connectedServices: async () => {
      if (calls++) throw new Error("composio down");
      return { gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] }, googlecalendar: { connected: false } };
    } });
    const limited: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["ca_older"] } };
    await s.store.patchBot(s.chief.id, { connectorScopes: limited });
    const watch3 = (await s.proactive.ensureWatch())!;
    await s.proactive.checks.check(watch3, { manual: true });
    const gmail3 = s.reads.flatMap((slug, index) => (slug.startsWith("GMAIL_") ? [s.accounts[index]] : []));
    expect(gmail3.length).toBeGreaterThan(0);
    expect(new Set(gmail3)).toEqual(new Set(["ca_older"]));
  });

  it("ask for the accounts again after a failed lookup instead of keeping its fallback for the session", async () => {
    let calls = 0;
    const s = await setup({ connectedServices: async () => {
      if (++calls === 2) throw new Error("composio down");
      return {
        gmail: { connected: true, accounts: [{ id: "ca_newest", status: "ACTIVE" }, { id: "ca_older", status: "ACTIVE" }] },
        googlecalendar: { connected: true, accounts: [{ id: "ca_cal_newest", status: "ACTIVE" }, { id: "ca_cal_older", status: "ACTIVE" }] },
      };
    } });
    const limited: ConnectorScopes = { apps: { gmail: "read", googlecalendar: "read" }, accounts: { gmail: ["ca_older"] } };
    await s.store.patchBot(s.chief.id, { connectorScopes: limited });
    const watch4 = (await s.proactive.ensureWatch())!;
    await s.proactive.checks.check(watch4, { manual: true });
    const named = (prefix: string) => s.reads.flatMap((slug, index) => (slug.startsWith(prefix) ? [s.accounts[index]] : []));
    expect(new Set(named("GMAIL_"))).toEqual(new Set(["ca_older"]));
    expect(named("GOOGLECALENDAR_")).toContain("ca_cal_newest");
  });

  it("belong to the main agent only: a briefing routine of another bot reads nothing", async () => {
    const s = await setup();
    const other = await s.store.createBot({ name: "Scout" });
    const routine = await s.routines().create({ name: "Scout brief", prompt: "Watch.", botId: other.id, schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + 60_000 },
      checks: ["mail"], deliver: "brief" });
    expect(await s.proactive.checks.check(routine, { manual: true })).toEqual({});
    expect(s.reads).toEqual([]);
  });
});

describe("the suggestion to add a helper-model key", () => {
  const suggested = async (options: { cloud?: boolean; team?: boolean }) => {
    const s = await setup(options);
    const watch = (await s.proactive.ensureWatch()) ?? { id: "none", botId: s.chief.id, deliver: "brief", checks: ["mail"] } as never;
    await s.proactive.checks.check(watch, { manual: true });
    return s.store.messagesFor(s.store.bot(s.chief.id)!.threadId).filter((message) => message.setupSuggestion);
  };

  it("is posted once on a desktop with Gmail connected and no helper model", async () => {
    expect(await suggested({ cloud: false })).toHaveLength(1);
  });

  it("is never posted on Cloud, nor on a hosted team workspace or a Team Cloud", async () => {
    expect(await suggested({ cloud: true })).toEqual([]);
    expect(await suggested({ cloud: false, team: true })).toEqual([]);
    expect(await suggested({})).toEqual([]);
  });
});

describe("proactive lifecycle with deferred writer", () => {
  it("timer begins a watch creation, writer held: advancing beyond the next period shows no overlap", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    let held = true;
    let resolveHeld: () => void = () => {};
    const heldPromise = new Promise<void>((resolve) => { resolveHeld = resolve; });
    const writes: unknown[] = [];
    const s = await setup({
      configured: () => configured,
      writeDocument: async (doc) => {
        writes.push(doc);
        if (held) await heldPromise;
      },
    });
    // composio not configured yet: ensureWatch does nothing
    await s.proactive.ensureWatch();
    expect(s.routines().listRoutines()).toEqual([]);
    s.proactive.start();
    // Enable composio so the tick can create the watch
    configured = true;
    // Advance past the first period: the tick fires, but the writer is held
    await vi.advanceTimersByTimeAsync(60_000);
    // The writer is held: only one write attempt started
    expect(writes.length).toBe(1);
    // Advance past another full period: no second tick should fire (no overlap)
    await vi.advanceTimersByTimeAsync(60_000);
    // Still only one pending write attempt, not two
    expect(writes.length).toBe(1);
    // Release the writer
    held = false;
    resolveHeld();
    await vi.advanceTimersByTimeAsync(0);
    // Now the routine is created
    expect(s.routines().listRoutines().length).toBe(1);
    await s.proactive.stop();
  });

  it("stop() stays pending until the held writer resolves", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    let resolveHeld: () => void = () => {};
    const heldPromise = new Promise<void>((resolve) => { resolveHeld = resolve; });
    const s = await setup({
      configured: () => configured,
      writeDocument: async () => {
        await heldPromise;
      },
    });
    await s.proactive.ensureWatch();
    s.proactive.start();
    configured = true;
    await vi.advanceTimersByTimeAsync(60_000);
    // stop() should not resolve while the writer is held
    const stopPromise = s.proactive.stop();
    const raced = await Promise.race([stopPromise.then(() => "stopped"), Promise.resolve("pending")]);
    expect(raced).toBe("pending");
    // Release the writer
    resolveHeld();
    await expect(stopPromise).resolves.toBeUndefined();
  });

  it("no new timer after stop()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    const s = await setup({ configured: () => configured });
    await s.proactive.ensureWatch();
    s.proactive.start();
    configured = true;
    await vi.advanceTimersByTimeAsync(60_000);
    await s.proactive.stop();
    const routinesBefore = s.routines().listRoutines().length;
    // Advance well past the period: no tick should fire
    await vi.advanceTimersByTimeAsync(300_000);
    expect(s.routines().listRoutines().length).toBe(routinesBefore);
  });

  it("stop()/restart while held cannot start a second loop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    let held = true;
    let resolveHeld: () => void = () => {};
    const heldPromise = new Promise<void>((resolve) => { resolveHeld = resolve; });
    const writes: unknown[] = [];
    const s = await setup({
      configured: () => configured,
      writeDocument: async (doc) => {
        writes.push(doc);
        if (held) await heldPromise;
      },
    });
    await s.proactive.ensureWatch();
    s.proactive.start();
    configured = true;
    await vi.advanceTimersByTimeAsync(60_000);
    // stop() while held
    const stopPromise = s.proactive.stop();
    // restart while stop is pending
    s.proactive.start();
    // Only one timer should be armed
    await vi.advanceTimersByTimeAsync(60_000);
    // Still only one write attempt (the original tick)
    expect(writes.length).toBe(1);
    // Release the writer so stop can complete
    held = false;
    resolveHeld();
    await expect(stopPromise).resolves.toBeUndefined();
    await s.proactive.stop();
  });

  it("a failing task is observed once and the next tick can retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    let fail = true;
    let callCount = 0;
    const s = await setup({
      configured: () => configured,
      writeDocument: async () => {
        callCount++;
        if (fail) throw new Error("writer failure");
      },
    });
    await s.proactive.ensureWatch();
    s.proactive.start();
    configured = true;
    // First tick: writer fails
    await vi.advanceTimersByTimeAsync(60_000);
    expect(callCount).toBe(1);
    // Second tick: writer still fails
    await vi.advanceTimersByTimeAsync(60_000);
    expect(callCount).toBe(2);
    // Third tick: writer succeeds
    fail = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(callCount).toBe(3);
    expect(s.routines().listRoutines().length).toBe(1);
    await s.proactive.stop();
  });

  it("repeated start() is idempotent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    const s = await setup({ configured: () => configured });
    await s.proactive.ensureWatch();
    s.proactive.start();
    s.proactive.start();
    s.proactive.start();
    configured = true;
    await vi.advanceTimersByTimeAsync(60_000);
    // Only one routine created
    expect(s.routines().listRoutines().length).toBe(1);
    await s.proactive.stop();
  });

  it("stop();start() while held runs again after the old task settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let configured = false;
    let held = true;
    let resolveHeld: () => void = () => {};
    const heldPromise = new Promise<void>((resolve) => { resolveHeld = resolve; });
    const writes: unknown[] = [];
    const s = await setup({
      configured: () => configured,
      writeDocument: async (doc) => {
        writes.push(doc);
        if (held) await heldPromise;
      },
    });
    // Spy on brief.tick to count timer firings
    const briefTick = vi.spyOn(s.proactive.brief, "tick");
    await s.proactive.ensureWatch();
    s.proactive.start();
    configured = true;
    // First tick fires, writer is held
    await vi.advanceTimersByTimeAsync(60_000);
    expect(briefTick).toHaveBeenCalledTimes(1);
    // stop() while held
    const stopPromise = s.proactive.stop();
    // start() while stop is still pending (held writer)
    s.proactive.start();
    // Release the writer so stop completes and the old task settles
    held = false;
    resolveHeld();
    await expect(stopPromise).resolves.toBeUndefined();
    // The restart should have armed a new timer: advance past the period
    await vi.advanceTimersByTimeAsync(60_000);
    // The restart's tick should have fired (brief.tick called again)
    expect(briefTick).toHaveBeenCalledTimes(2);
    await s.proactive.stop();
  });

  it("concurrent direct ensureWatch calls coalesce into one creation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let held = true;
    let resolveHeld: () => void = () => {};
    const heldPromise = new Promise<void>((resolve) => { resolveHeld = resolve; });
    const writes: unknown[] = [];
    const s = await setup({
      writeDocument: async (doc) => {
        writes.push(doc);
        if (held) await heldPromise;
      },
    });
    // Fire three concurrent ensureWatch calls
    const allPromise = Promise.all([s.proactive.ensureWatch(), s.proactive.ensureWatch(), s.proactive.ensureWatch()]);
    // Release the writer so the first call can complete
    held = false;
    resolveHeld();
    const [r1, r2, r3] = await allPromise;
    // All resolve to the same routine
    expect(r1).not.toBeNull();
    expect(r2).toBe(r1);
    expect(r3).toBe(r1);
    // Only one write happened
    expect(writes.length).toBe(1);
    // Only one routine exists
    expect(s.routines().listRoutines().length).toBe(1);
  });

  it("the fixed generic error marker is logged and no raw error text appears", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const logged: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { logged.push(String(args[0])); });
    let configured = false;
    let fail = true;
    const s = await setup({
      configured: () => configured,
      writeDocument: async () => {
        if (fail) throw new Error("secret-db-token-abc123");
      },
    });
    await s.proactive.ensureWatch();
    s.proactive.start();
    configured = true;
    // First tick: writer fails with an error containing secrets
    await vi.advanceTimersByTimeAsync(60_000);
    // The error log should contain the fixed generic message, not the raw error text
    const tickLogs = logged.filter((l) => l.includes("watch:"));
    expect(tickLogs.length).toBeGreaterThan(0);
    for (const log of tickLogs) {
      expect(log).not.toContain("secret-db-token-abc123");
    }
    expect(tickLogs.some((l) => l.includes("scheduled check failed"))).toBe(true);
    warn.mockRestore();
    await s.proactive.stop();
  });
});
