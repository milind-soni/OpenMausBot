// @vitest-environment happy-dom
// The Cloud line beside the keep-awake switch, drawn for real next to the missed-runs line as the Automations page draws
// them: the same people as the missed-runs line, never both at once, and gone for good once that line's Not now is pressed.
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutineRun } from "@/lib/routines";

const facts = vi.hoisted(() => ({
  account: { status: "signed-out" } as Record<string, unknown> | null,
  local: true,
  branded: false,
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/components/onboarding/WelcomeGate", () => ({ localDesktopPage: () => facts.local }));
vi.mock("@/components/ProIntroduction", () => ({ useCloudPlan: () => ({ view: { kind: "signed-out" }, account: facts.account }) }));
vi.mock("@/lib/brand", async (original) => ({
  ...await original<typeof import("@/lib/brand")>(), brandStatus: () => (facts.branded ? { source: "file", brand: { name: "Acme" } } : { source: "default" }),
}));
const saved = vi.hoisted(() => ({ bodies: [] as unknown[] }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  // The saved record never comes back: the lines must not wait for it.
  api: vi.fn((_path: string, init: { body: string }) => { saved.bodies.push(JSON.parse(init.body)); return new Promise(() => {}); }),
}));

const { track } = await import("@/lib/analytics");
const { BotEditorStore, initialState } = await import("@/state/store");
const { KeepAwakeCloudLine, MissedRunsLine, resetMissedRunsLineForTest } = await import("./MissedRunsLine");

const HOUR = 3_600_000;
const missed = (count: number): RoutineRun => {
  const finishedAt = Date.now() - HOUR, firstAt = finishedAt - 5 * HOUR;
  return { id: `m${count}`, routineId: "r1", routineName: "Brief", target: "bot", botId: "b1", runOn: "maus", scheduledFor: firstAt, status: "missed", manual: false,
    createdAt: finishedAt, finishedAt, errorParams: { count, why: "routines.server.part.computerOff" }, skipped: { count, firstAt, lastAt: finishedAt - HOUR } };
};
const ROUTINES = [{ id: "r1", target: "bot" as const, runOn: "maus" as const }] as never[];
const BOTS = [{ id: "b1" }];
const PLAN = { status: "connected", account: { id: "a", email: "person@example.test" }, entitlement: { plan: "pro", tier: "pro", status: "active", expiresAt: Date.now() + 30 * 24 * HOUR, version: 2 } };

let host: HTMLDivElement, root: Root, dispatch: ReturnType<typeof vi.fn>;
const wakeLine = () => document.body.querySelector<HTMLElement>("[data-keep-awake-cloud-line]");
const missedLine = () => document.body.querySelector<HTMLElement>("[data-missed-runs-line]");
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
async function render({ runs = [] as RoutineRun[], config = {} as Record<string, unknown>, sold = true } = {}) {
  (window as unknown as { ogb: unknown }).ogb = {
    remoteClient: { active: false }, cloudAccount: {},
    desktopNotices: { state: async () => ({ seen: [], cloud: sold }) },
  };
  const state = { ...initialState, connected: true, hydrated: true as const, config: { features: {}, onboarding: { hintsSeen: [] }, ...config } as never };
  const lines = { runs, routines: ROUTINES, bots: BOTS };
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} } as never,
    children: createElement(Fragment, null, createElement(KeepAwakeCloudLine, lines), createElement(MissedRunsLine, lines)),
  })));
  await flush();
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  dispatch = vi.fn();
  facts.account = { status: "signed-out" }; facts.local = true; facts.branded = false;
  saved.bodies = [];
  resetMissedRunsLineForTest();
  localStorage.clear();
  vi.mocked(track).mockClear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); delete (window as unknown as { ogb?: unknown }).ogb; });

describe("the Cloud line beside the keep-awake switch", () => {
  it("someone with no Cloud: one sentence and Add a Cloud, which opens Add a Cloud from Automations", async () => {
    await render();
    expect(wakeLine()!.textContent).toBe("A Cloud keeps running while this computer is off. Add a Cloud");
    expect(missedLine()).toBeNull();
    await act(async () => wakeLine()!.querySelector<HTMLElement>("[data-keep-awake-cloud-add]")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "openCloudAdd", source: "app_routines" });
    expect(track).not.toHaveBeenCalled();
  });

  it("never beside the missed-runs line: while that line shows, this one is hidden", async () => {
    await render({ runs: [missed(3)] });
    expect(missedLine()).not.toBeNull();
    expect(wakeLine()).toBeNull();
  });

  it("the missed-runs line's Not now hides both at once and for good, without waiting for the saved record", async () => {
    await render({ runs: [missed(3)] });
    await act(async () => missedLine()!.querySelector<HTMLElement>("[data-missed-runs-not-now]")!.click());
    await flush();
    expect(missedLine()).toBeNull();
    expect(wakeLine()).toBeNull();
    expect(saved.bodies).toEqual([{ onboarding: { hintsSeen: ["missed-runs-cloud"] } }]);
    // A later visit with no missed runs, reading only the record.
    resetMissedRunsLineForTest();
    act(() => root.unmount());
    root = createRoot(host);
    await render({ config: { onboarding: { hintsSeen: ["missed-runs-cloud"] } } });
    expect(wakeLine()).toBeNull();
  });

  it("nothing for a Cloud plan holder or a team", async () => {
    facts.account = PLAN;
    await render();
    expect(wakeLine()).toBeNull();
    facts.account = { status: "signed-out" };
    await render({ config: { team: { id: "t" } } });
    expect(wakeLine()).toBeNull();
  });

  it("nothing in a branded app, with Promotional messages off, or where Cloud offers are not allowed", async () => {
    const fresh = async (options?: Parameters<typeof render>[0]) => {
      act(() => root.unmount());
      root = createRoot(host);
      await render(options);
      return wakeLine();
    };
    facts.branded = true;
    expect(await fresh()).toBeNull();
    facts.branded = false;
    expect(await fresh({ config: { features: { promotions: false } } })).toBeNull();
    expect(await fresh({ sold: false }), "an app not sold here").toBeNull();
    expect(await fresh({ config: { cloudHome: true } }), "a Cloud's own page").toBeNull();
    facts.local = false;
    expect(await fresh(), "not this computer's page").toBeNull();
    facts.local = true;
    expect(await fresh()).not.toBeNull();
  });
});
