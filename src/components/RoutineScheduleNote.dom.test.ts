// @vitest-environment happy-dom
// The routine editor's note on where a routine runs, drawn for real on this computer's own page: its first sentences always,
// and Add a Cloud only where the Cloud popup's gates allow an offer.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const facts = vi.hoisted(() => ({ account: { status: "signed-out" } as Record<string, unknown>, view: { kind: "signed-out" } as Record<string, unknown> }));
vi.mock("@/components/onboarding/WelcomeGate", () => ({ localDesktopPage: () => true }));
vi.mock("@/components/ProIntroduction", () => ({ useCloudPlan: () => ({ view: facts.view, account: facts.account }) }));

const { BotEditorStore, initialState } = await import("@/state/store");
const { RoutineScheduleNote } = await import("./RoutineScheduleNote");

const INFO = "Runs while MausBot is open on this computer. It can't wake a sleeping computer; a run missed by less than 12 hours happens when the app is back.";
let host: HTMLDivElement, root: Root, dispatch: ReturnType<typeof vi.fn>;
const note = () => document.body.querySelector<HTMLElement>("[data-routine-schedule-note]");
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
async function render({ config = {} as Record<string, unknown>, organization = false } = {}) {
  (window as unknown as { ogb: unknown }).ogb = {
    remoteClient: { active: false }, cloudAccount: {},
    desktopNotices: { state: async () => ({ seen: [], cloud: true }) },
    organization: { state: async () => (organization ? { status: "connected", organization: { id: "o", name: "Acme" } } : { status: "signed-out" }), onState: () => () => {} },
  };
  const state = { ...initialState, connected: true, hydrated: true as const, config: { features: {}, ...config } as never };
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} } as never,
    children: createElement(RoutineScheduleNote),
  })));
  await flush();
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  dispatch = vi.fn();
  facts.account = { status: "signed-out" }; facts.view = { kind: "signed-out" };
});
afterEach(() => { act(() => root.unmount()); host.remove(); delete (window as unknown as { ogb?: unknown }).ogb; });

describe("the routine's schedule note on this computer", () => {
  it("someone who may buy: where it runs, then Add a Cloud", async () => {
    await render();
    expect(note()!.textContent).toBe(`${INFO} To run routines 24/7, add a Cloud.`);
    await act(async () => note()!.querySelector<HTMLElement>("button")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "openCloudAdd", source: "app_routines" });
  });

  it("Promotional messages off, a Team Cloud's page or an organization's desktop: where it runs, and no offer", async () => {
    for (const setup of [{ config: { features: { promotions: false } } }, { config: { team: { id: "t" } } }, { organization: true }]) {
      await render(setup);
      expect(note()!.textContent, JSON.stringify(setup)).toBe(INFO);
      expect(note()!.querySelector("button"), JSON.stringify(setup)).toBeNull();
      expect(note()!.dataset.routineScheduleNote).toBe("local");
    }
  });
});
