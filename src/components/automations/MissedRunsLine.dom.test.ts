// @vitest-environment happy-dom
// The Automations page's missed-runs line, drawn for real: who sees it (someone with no Cloud plan, on this computer's own
// page, where the Cloud popup's gates allow an offer), its exact words, Add a Cloud, Not now for good, and the Promotional
// messages switch.
import { act, createElement } from "react";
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
  api: vi.fn(async (_path: string, init: { body: string }) => { saved.bodies.push(JSON.parse(init.body)); return { features: {}, onboarding: JSON.parse(init.body).onboarding }; }),
}));

const { track } = await import("@/lib/analytics");
const { BotEditorStore, initialState } = await import("@/state/store");
const { MissedRunsLine, resetMissedRunsLineForTest } = await import("./MissedRunsLine");

const HOUR = 3_600_000;
const missed = (count: number, extra: Partial<RoutineRun> = {}): RoutineRun => {
  const finishedAt = Date.now() - HOUR, firstAt = finishedAt - 5 * HOUR;
  return { id: `m${count}`, routineId: "r1", routineName: "Brief", target: "bot", botId: "b1", runOn: "maus", scheduledFor: firstAt, status: "missed", manual: false,
    createdAt: finishedAt, finishedAt, errorParams: { count, why: "routines.server.part.computerOff" }, skipped: { count, firstAt, lastAt: finishedAt - HOUR }, ...extra };
};
const ROUTINES = [{ id: "r1", target: "bot" as const, runOn: "maus" as const }] as never[];
const BOTS = [{ id: "b1" }];

let host: HTMLDivElement, root: Root, dispatch: ReturnType<typeof vi.fn>;
const line = () => document.body.querySelector<HTMLElement>("[data-missed-runs-line]");
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
async function render({ runs = [missed(3)], config = {} as Record<string, unknown>, sold = true }: { runs?: RoutineRun[]; config?: Record<string, unknown>; sold?: boolean } = {}) {
  (window as unknown as { ogb: unknown }).ogb = {
    remoteClient: { active: false }, cloudAccount: {},
    desktopNotices: { state: async () => ({ seen: [], cloud: sold }) },
  };
  const state = { ...initialState, connected: true, hydrated: true as const, config: { features: {}, onboarding: { hintsSeen: [] }, ...config } as never };
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} } as never,
    children: createElement(MissedRunsLine, { runs, routines: ROUTINES, bots: BOTS }),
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

describe("the missed-runs line", () => {
  it("someone with no Cloud: the count, why, what a Cloud does, Add a Cloud and Not now", async () => {
    await render();
    expect(line()!.textContent).toBe("3 scheduled runs were missed in the last 7 days because this computer was asleep or MausBot was not running. "
      + "A Cloud runs your automations while this computer is off. Add a Cloud Not now");
    expect(vi.mocked(track).mock.calls).toEqual([["missed_runs_line", { action: "shown" }]]);
    await act(async () => line()!.querySelector<HTMLElement>("[data-missed-runs-add]")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "openCloudAdd", source: "app_missed_runs" });
    expect(vi.mocked(track)).toHaveBeenLastCalledWith("missed_runs_line", { action: "clicked" });
  });

  it("one run in the singular; signed in with no plan sees it too", async () => {
    facts.account = { status: "connected", account: { id: "a", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 } };
    await render({ runs: [missed(1, { skipped: undefined, scheduledFor: Date.now() - 3 * HOUR })] });
    expect(line()!.textContent).toMatch(/^1 scheduled run was missed in the last 7 days because this computer was asleep or MausBot was not running\. A Cloud runs/);
  });

  it("Not now hides it for good: saved in the workspace record, and not shown again once that record says so", async () => {
    await render();
    await act(async () => line()!.querySelector<HTMLElement>("[data-missed-runs-not-now]")!.click());
    await flush();
    expect(line()).toBeNull();
    expect(saved.bodies).toEqual([{ onboarding: { hintsSeen: ["missed-runs-cloud"] } }]);
    expect(vi.mocked(track)).toHaveBeenLastCalledWith("missed_runs_line", { action: "dismissed" });
    expect(dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { features: {}, onboarding: { hintsSeen: ["missed-runs-cloud"] } } });
    // A later visit: a fresh page that reads only the record.
    localStorage.clear();
    act(() => root.unmount());
    root = createRoot(host);
    await render({ config: { onboarding: { hintsSeen: ["missed-runs-cloud"] } } });
    expect(line()).toBeNull();
  });

  it("Promotional messages off: nothing", async () => {
    await render({ config: { features: { promotions: false } } });
    expect(line()).toBeNull();
    expect(track).not.toHaveBeenCalled();
  });

  it("nothing for someone who already has a Cloud plan, a checkout open, or a team", async () => {
    facts.account = { status: "connected", account: { id: "a", email: "person@example.test" }, entitlement: { plan: "pro", tier: "pro", status: "active", expiresAt: Date.now() + 30 * 24 * HOUR, version: 2 } };
    await render();
    expect(line()).toBeNull();
    facts.account = { status: "connected", account: { id: "a", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 }, checkout: { plan: "pro", startedAt: Date.now() } };
    await render();
    expect(line()).toBeNull();
    facts.account = { status: "signed-out" };
    await render({ config: { team: { id: "t" } } });
    expect(line()).toBeNull();
  });

  it("nothing where Cloud offers are not allowed: not this computer's page, a Cloud's page, a branded or unpackaged app, an unknown sign-in", async () => {
    facts.local = false;
    await render();
    expect(line()).toBeNull();
    facts.local = true;
    await render({ config: { cloudHome: true } });
    expect(line()).toBeNull();
    await render({ sold: false });
    expect(line()).toBeNull();
    facts.branded = true;
    await render();
    expect(line()).toBeNull();
    facts.branded = false; facts.account = null;
    await render();
    expect(line()).toBeNull();
  });

  it("nothing at zero: no run missed, or only short sleeps", async () => {
    await render({ runs: [] });
    expect(line()).toBeNull();
    await render({ runs: [missed(4, { skipped: { count: 4, firstAt: Date.now() - 90 * 60_000, lastAt: Date.now() - 80 * 60_000 } })] });
    expect(line()).toBeNull();
    expect(track).not.toHaveBeenCalled();
  });
});
