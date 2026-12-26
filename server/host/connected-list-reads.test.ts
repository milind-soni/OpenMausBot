// How often a routine's checks read the connected apps list, counted at the connected-apps service: each read costs that
// service several requests to Composio, whose limit every installation shares.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCloudPower, registerCloudPower, type CloudPower } from "../cloud-power.ts";
import * as composio from "../composio.ts";
import type { AppConfig } from "../config.ts";
import { UNSEEN_CHECK_WAKE_MS } from "../routine-due.ts";
import { RoutineManager, type RoutineChecks, type RoutineInput } from "../routines.ts";
import { Store } from "../store.ts";
import { startFakeConnectedApps, type FakeConnectedApps } from "../testing/fake-connected-apps.ts";
import { createProactive, type ProactiveDeps } from "./proactive.ts";

const MINUTE = 60_000;
const TICK = 15 * MINUTE;
const CFG = {} as AppConfig;
const active = (...ids: string[]) => ids.map((id) => ({ id, status: "ACTIVE" }));
const dirs: string[] = [];
const powers: CloudPower[] = [];
// Later in each test than in the one before: when a sign-in was last started here is kept for the whole process.
let clock = Date.parse("2026-12-26T08:00:00Z");
let apps: FakeConnectedApps;

beforeEach(async () => {
  clock += 7 * 24 * 60 * MINUTE;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  apps = await startFakeConnectedApps();
  apps.connected = {};
  composio.setManagedBrokerAccess({ url: apps.url, token: apps.token });
});
afterEach(async () => {
  registerCloudPower(null);
  composio.setManagedBrokerAccess(null);
  for (const power of powers.splice(0)) power.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  await apps.close();
});

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-list-reads-"));
  dirs.push(dir);
  return dir;
};

/** The default watch, on the routine engine and the real connected-apps client. `beforeRead` runs each time a check, having
 * looked, goes to read an app. */
function setup(beforeRead?: () => void) {
  const dataDir = folder();
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot({ name: "MausBot" });
  store.setChiefOfStaff(bot.id);
  let routines: RoutineManager | null = null;
  const relayMcp: ProactiveDeps["composio"]["relayMcp"] = (cfg, ...rest) => {
    beforeRead?.();
    return composio.relayMcp(cfg, ...rest);
  };
  const proactive = createProactive({
    store, cfg: CFG, dataDir, team: false, routines: () => routines, composio: { ...composio, relayMcp },
    registry: { get: () => ({ driverKind: "claudeAgent", adapter: {} as never }) },
    mainThread: (botId) => store.bot(botId)?.threadId, threadBusy: () => false, notify: () => {}, engineName: () => "Claude", needsYou: () => [],
    hostTimeZone: () => "UTC", decide: () => {}, stale: () => false, release: () => {}, owned: () => {},
  });
  let checked: Promise<unknown> | undefined;
  const checks: RoutineChecks = { ...proactive.checks, check: (routine, context) => (checked = proactive.checks.check(routine, context)) as ReturnType<RoutineChecks["check"]> };
  const manager = new RoutineManager({ file: join(dataDir, "routines.json"), botState: () => "ready", createTask: () => ({ threadId: "t" }), startTurn: async () => {}, checks });
  routines = manager;
  const watch = proactive.ensureWatch()!;
  const counted = async (work: () => Promise<unknown>): Promise<number> => {
    const before = apps.listReads;
    await work();
    return apps.listReads - before;
  };
  /** The checks due now, as the scheduler runs them. */
  const due = () => counted(async () => {
    checked = undefined;
    await manager.tick();
    expect(checked, "a check was due").toBeDefined();
    await checked;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    store, bot, due,
    edit: (patch: Partial<RoutineInput>) => manager.update(watch.id, patch)!,
    runNow: () => counted(() => proactive.checks.check(manager.listRoutines()[0]!, { manual: true })),
    /** The next `count` checks, 15 minutes apart: how often each read the list. */
    async next(count: number): Promise<number[]> {
      const reads: number[] = [];
      for (let tick = 0; tick < count; tick += 1) {
        clock += TICK;
        reads.push(await due());
      }
      return reads;
    },
    wakesAt: () => manager.nextDueAt(),
  };
}
const connectHere = () => composio.authorizeService(CFG, "gmail").catch(() => undefined);
const mailReads = () => apps.calls.filter((call) => call.tool === "GMAIL_FETCH_EMAILS").length;
const named = (prefix: string) => new Set(apps.calls.filter((call) => call.tool.startsWith(prefix)).map((call) => call.item.account));

describe("the connected apps list, as a routine's checks read it", () => {
  it.each([
    ["Gmail", { gmail: true }, { gmail: active("ca_mail") }],
    ["Gmail and Calendar", { gmail: true, googlecalendar: true }, { gmail: active("ca_mail"), googlecalendar: active("ca_cal") }],
    ["Outlook and Calendar", { outlook: true, googlecalendar: true }, { outlook: active("ca_outlook"), googlecalendar: active("ca_cal") }],
    ["two accounts of each", { gmail: true, googlecalendar: true }, { gmail: active("ca_b", "ca_a"), googlecalendar: active("ca_d", "ca_c") }],
  ])("is read once by each check with %s connected", async (_what, connected, accounts) => {
    Object.assign(apps, { connected, accounts });
    expect(await setup().next(4)).toEqual([1, 1, 1, 1]);
  });

  it("is read once an hour while nothing is connected", async () => {
    expect(await setup().next(9)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });

  it("is read by the next check after an app was connected here, and that check reads its mail", async () => {
    const home = setup();
    expect(await home.next(2)).toEqual([1, 0]);
    await connectHere();
    apps.connected = { gmail: true };
    expect(await home.next(1)).toEqual([1]);
    expect(mailReads()).toBe(1);
  });

  it("is read by the next check after a connection changed here with no sign-in, such as another Composio key's apps", async () => {
    const home = setup();
    expect(await home.next(2)).toEqual([1, 0]);
    composio.connectionsChanged(CFG);
    apps.connected = { gmail: true };
    expect(await home.next(1)).toEqual([1]);
    expect(mailReads()).toBe(1);
  });

  it("is read by each check while a sign-in started here may still be open, once more after that, then hourly", async () => {
    const home = setup();
    expect(await home.next(2)).toEqual([1, 0]);
    clock += MINUTE;
    await connectHere();
    clock += TICK - MINUTE;
    expect([await home.due(), ...await home.next(6)]).toEqual([1, 1, 1, 0, 0, 0, 1]);
  });

  it("shows an app connected elsewhere within the hour", async () => {
    const home = setup();
    await home.next(1);
    apps.connected = { gmail: true };
    expect(await home.next(3)).toEqual([0, 0, 0]);
    expect(mailReads()).toBe(0);
    expect(await home.next(1)).toEqual([1]);
    expect(mailReads()).toBe(1);
  });

  it("is read by the next check too when an app that was connected is missing from it, then hourly", async () => {
    const home = setup();
    apps.connected = { gmail: true };
    await home.next(1);
    apps.connected = {};
    expect(await home.next(1)).toEqual([1]);
    apps.connected = { gmail: true };
    expect(await home.next(1)).toEqual([1]);
    expect(mailReads()).toBe(2);
    apps.connected = {};
    expect(await home.next(6)).toEqual([1, 1, 0, 0, 0, 1]);
  });

  it("is read at once when the person runs the routine now", async () => {
    const home = setup();
    await home.next(1);
    apps.connected = { gmail: true };
    expect(await home.next(1)).toEqual([0]);
    expect(await home.runNow()).toBe(1);
    expect(mailReads()).toBe(1);
  });

  it("is read again by the next check after a read that failed, whatever the one before it found", async () => {
    const home = setup();
    expect(await home.next(2)).toEqual([1, 0]);
    apps.inventoryFailsAfter = 0;
    expect(await home.runNow()).toBeGreaterThan(0);
    expect((await home.next(1))[0]).toBeGreaterThan(0);
    delete apps.inventoryFailsAfter;
    expect(await home.next(2)).toEqual([1, 0]);
  });

  it.each([
    ["the routine checks", (home: ReturnType<typeof setup>) => void home.edit({ checks: ["calendar"] }), (home: ReturnType<typeof setup>) => void home.edit({ checks: ["calendar", "mail"] })],
    ["its bot may use", (home: ReturnType<typeof setup>) => void home.store.patchBot(home.bot.id, { connectorScopes: { apps: { googlecalendar: "read" } } }),
      (home: ReturnType<typeof setup>) => void home.store.patchBot(home.bot.id, { connectorScopes: { apps: { googlecalendar: "read", gmail: "read" } } })],
  ])("is read by the next check once another app is one %s", async (_what, narrow, widen) => {
    const home = setup();
    narrow(home);
    await home.next(1);
    apps.connected = { gmail: true };
    expect(await home.next(1)).toEqual([0]);
    widen(home);
    expect(await home.next(1)).toEqual([1]);
    expect(mailReads()).toBe(1);
  });
});

describe("the account a check reads when one is added or removed after it looked", () => {
  it("is never the one that was added", async () => {
    Object.assign(apps, { connected: { gmail: true, googlecalendar: true }, accounts: { gmail: active("ca_mail"), googlecalendar: active("ca_cal") } });
    const home = setup(() => { apps.accounts = { gmail: active("ca_mail_new", "ca_mail"), googlecalendar: active("ca_cal_new", "ca_cal") }; });
    // Named, though it was the app's only one: Composio refuses a read that names none once the app has two.
    await home.next(2);
    expect(named("GMAIL_")).toEqual(new Set(["ca_mail"]));
    expect(named("GOOGLECALENDAR_")).toEqual(new Set(["ca_cal"]));
  });

  it("is never another than the one the routine is limited to while the list leaves that out: Composio refuses a read that names none of several", async () => {
    const both = { gmail: active("ca_other", "ca_mine"), googlecalendar: active("ca_other_cal", "ca_mine_cal") };
    Object.assign(apps, { connected: { gmail: true, googlecalendar: true }, accounts: both });
    const home = setup();
    home.edit({ accounts: { gmail: "ca_mine", googlecalendar: "ca_mine_cal" } });
    const accountsRead = async () => {
      apps.calls.length = 0;
      await home.next(1);
      return [...named("GMAIL_"), ...named("GOOGLECALENDAR_")];
    };
    expect(await accountsRead()).toEqual(["ca_mine", "ca_mine_cal"]);
    apps.accounts = { gmail: active("ca_other"), googlecalendar: active("ca_other_cal") };
    expect(await accountsRead()).toEqual([undefined, undefined]);
    apps.accounts = both;
    expect(await accountsRead()).toEqual(["ca_mine", "ca_mine_cal"]);
  });

  it("stays the one the routine is limited to when that was removed, so Composio refuses the read", async () => {
    Object.assign(apps, { connected: { gmail: true }, accounts: { gmail: active("ca_other", "ca_mine") } });
    const home = setup(() => { apps.accounts = { gmail: active("ca_other") }; });
    home.edit({ accounts: { gmail: "ca_mine" } });
    expect(await home.next(1)).toEqual([1]);
    expect(named("GMAIL_")).toEqual(new Set(["ca_mine"]));
  });
});

describe("the connected apps list on a Cloud that sleeps", () => {
  function cloud() {
    const no = () => false;
    const power = createCloudPower({ dataDir: folder(), broadcast: () => {}, probes: { turn: no, run: no, handoff: no, liveCall: no, computer: no, maintenance: no, nextDueAt: () => null } });
    powers.push(power);
    registerCloudPower(power);
    return {
      awake: (ms: number) => { for (let left = ms; left > 0; left -= 5_000) { clock += Math.min(left, 5_000); power.tick(); } },
      asleep: (ms: number) => { clock += ms; power.tick(); },
    };
  }

  it("is read as it wakes, and shows an app connected while it slept", async () => {
    const { awake, asleep } = cloud();
    const home = setup();
    awake(TICK);
    expect(await home.due()).toBe(1);
    awake(TICK);
    expect(await home.due()).toBe(0);
    asleep(20 * MINUTE);
    apps.connected = { gmail: true };
    expect(await home.due()).toBe(1);
    expect(mailReads()).toBe(1);
  });

  it("wakes it no more often: a check that did not read the list leaves the next wake six hours on, and that one reads it", async () => {
    const { awake, asleep } = cloud();
    const home = setup();
    awake(TICK);
    expect(await home.due()).toBe(1);
    awake(TICK);
    expect(await home.due()).toBe(0);
    expect(home.wakesAt()).toBe(clock + UNSEEN_CHECK_WAKE_MS);
    asleep(UNSEEN_CHECK_WAKE_MS);
    expect(await home.due()).toBe(1);
  });
});
