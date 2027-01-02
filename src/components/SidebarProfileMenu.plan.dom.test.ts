// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudPlanSnapshot } from "../../electron/cloud-account.mjs";

const store = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock("@/state/store", async original => ({ ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: [], instances: [], config: store.config }, dispatch: () => {} }) }));
import { usePlanEntry, type PlanEntry } from "./SidebarProfileMenu";

// Plan & billing's Upgrade in the account menu: there while a bigger plan is, by the app's own plan read or, in a browser, by
// the plan its server last heard of.
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => { Object.assign(window, { ogb: undefined }); vi.unstubAllGlobals(); });
const OWNER = { kind: "session", scopes: ["admin"] } as never, GUEST = { kind: "session", scopes: [] } as never;
async function entry(session: never, ogb?: unknown): Promise<PlanEntry | null> {
  let seen: PlanEntry | null = null;
  Object.assign(window, { ogb });
  const root = createRoot(document.createElement("div"));
  const Probe = () => { seen = usePlanEntry(session); return null; };
  await act(async () => { root.render(createElement(Probe)); });
  for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise(done => setTimeout(done, 0)); });
  await act(async () => root.unmount());
  return seen;
}

it("in a browser: on a plan with a bigger one above it, for the Cloud's owner", async () => {
  for (const [cloudPlan, upgrade] of [["starter", true], ["personal", true], ["pro", true], ["max", false], [undefined, false]] as const) {
    store.config = { cloudHome: true, cloudPlan };
    expect((await entry(OWNER))?.upgrade, String(cloudPlan)).toBe(upgrade);
  }
  expect(await entry(GUEST)).toBeNull();
});

it("in the app: only while the account's plan can move up from here", async () => {
  store.config = { cloudHome: true, cloudPlan: "pro" };
  const app = (upgrades: Array<{ tier: string; amount: number }>, tier = "pro") => ({ cloudPlan: { manage: async () => {}, state: async (): Promise<CloudPlanSnapshot> =>
    ({ status: "paid", tier, usage: { tier, resetsAt: Date.UTC(2027, 1, 1), meters: [{ kind: "storage", used: 2, max: 10 }], upgrades } }) as CloudPlanSnapshot } });
  expect((await entry(OWNER, app([{ tier: "max", amount: 9900 }])))?.upgrade).toBe(true);
  expect((await entry(OWNER, app([])))?.upgrade, "the Admin changes no plans from the app").toBe(false);
  expect((await entry(OWNER, app([], "max")))?.upgrade).toBe(false);
});
