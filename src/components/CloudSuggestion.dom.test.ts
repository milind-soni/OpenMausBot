// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { track } from "@/lib/analytics";
import { CLOUD_POPUP_OFF, rememberCloudPopupHere } from "@/lib/cloud-popup";
import { completedRoutine, resultRunId } from "@/lib/cloud-suggestion";
import { BotEditorStore, initialState, type Message } from "@/state/store";
import { PairedSuggestion, ResultSuggestion } from "./CloudSuggestion";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const HOUR = 3600000;
const message = { role: "bot", kind: "text", automation: { trigger: "schedule", runId: "run-secret" } } as Message;
const bot = { id: "bot-secret" };
const routine = { id: "routine-secret", botId: bot.id, target: "bot", enabled: true, nextRunAt: Date.now() + HOUR, schedule: { type: "interval" } };
const run = { id: "run-secret", botId: bot.id, target: "bot", triggerSource: "schedule", status: "completed", finishedAt: Date.now(), routineId: routine.id };
let root: Root, host: HTMLDivElement;
const dispatch = vi.fn();
const account = vi.fn<() => Promise<unknown>>();
let ratio = 1;
const card = () => host.querySelector<HTMLElement>("[data-cloud-suggestion]");
async function render(phone = false, config = {}) {
  const state = { ...initialState, config: { features: {}, onboarding: { hintsSeen: [] }, ...config }, bots: [bot], routines: [routine], routineRuns: [run] };
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch } as never,
    children: phone ? createElement(PairedSuggestion) : createElement(ResultSuggestion, { botId: bot.id, message }),
  })));
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  localStorage.clear();
  vi.clearAllMocks();
  ratio = 1;
  account.mockResolvedValue({ status: "signed-out" });
  Object.assign(window, { ogb: {
    remoteClient: { active: false },
    cloudAccount: { state: account, onState: () => () => {} },
    desktopNotices: { state: async () => ({ cloud: true, seen: [] }) },
    cloudSendPage: { moveBots: vi.fn(), botMoveState: vi.fn() },
  } });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: (entries: unknown[]) => void) {}
    observe() { this.callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]); }
    disconnect() {}
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "ogb");
});

it("offers plans once, keeping identifiers inside the desktop action", async () => {
  await render();
  expect(card()?.dataset.cloudSuggestion).toBe("chat_result");
  await render();
  expect(track).toHaveBeenCalledTimes(1);
  await act(async () => card()!.querySelector("button")!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "openCloudAdd", source: "app_routines", cue: { kind: "chat_result", botId: bot.id, routineId: routine.id } });
  expect(track).toHaveBeenCalledWith("cloud_suggestion", { source: "app_routines", placement: "chat_result", action: "clicked" });
  expect(JSON.stringify(vi.mocked(track).mock.calls)).not.toContain("secret");
  expect(window.ogb!.cloudSendPage!.moveBots).not.toHaveBeenCalled();
  expect(card()).toBeNull();
  await render(true);
  expect(card()).toBeNull();
  rememberCloudPopupHere(Date.now() - 20 * 24 * HOUR);
  await render();
  expect(card()).toBeNull();
});

it("lets a paired user dismiss without closing settings or seeing another offer", async () => {
  await render(true);
  expect(card()?.dataset.cloudSuggestion).toBe("phone_paired");
  await act(async () => card()!.querySelector<HTMLButtonElement>("button[aria-label]")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  expect(card()).toBeNull();
  await render();
  expect(card()).toBeNull();
});

it("leaves the pairing flow only on an explicit click", async () => {
  await render(true);
  await act(async () => card()!.querySelector("button")!.click());
  expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: false }], [{ type: "openCloudAdd", source: "app_settings", cue: { kind: "phone_paired" } }]]);
});

it("does no account work offscreen or in the background", async () => {
  ratio = 0;
  await render();
  ratio = 1;
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await render(true);
  expect(account).not.toHaveBeenCalled();
  expect(track).not.toHaveBeenCalled();
});

it("does not consume the suggestion behind another dialog", async () => {
  host.setAttribute("role", "dialog");
  host.setAttribute("aria-modal", "true");
  await render();
  expect(card()).toBeNull();
  expect(track).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
});

it("skips a remote workspace before reading the account", async () => {
  Object.assign(window.ogb!, { remoteClient: { active: true } });
  await render();
  expect(account).not.toHaveBeenCalled();
});

it("does not sell Cloud while organization eligibility is unknown", async () => {
  Object.assign(window.ogb!, { organization: { state: async () => { throw new Error("offline"); }, onState: () => () => {} } });
  await render();
  expect(card()).toBeNull();
  expect(track).not.toHaveBeenCalled();
});

it("does not count a clipped card", async () => {
  ratio = 0.4;
  await render();
  expect(card()).toBeTruthy();
  expect(track).not.toHaveBeenCalled();
});

it.each([{ features: { promotions: false } }, { team: {} }, { cloudHome: true }, { onboarding: { hintsSeen: [CLOUD_POPUP_OFF] } }])("respects %j", async config => {
  await render(false, config);
  expect(card()).toBeNull();
  expect(track).not.toHaveBeenCalled();
});

it.each([null, { status: "connected", subscription: { status: "active", plan: "pro" }, machine: { status: "ready" } }])("skips unknown and subscribed accounts %j", async state => {
  account.mockResolvedValue(state);
  await render();
  expect(card()).toBeNull();
});

it("ignores incomplete or copied replies", () => {
  for (const change of [{ failed: true }, { partial: true }, { needsYou: true }, { recovered: true }, { copyOf: "other" }, { trigger: "manual" }]) {
    expect(resultRunId({ ...message, automation: { ...message.automation, ...change } } as Message)).toBeUndefined();
  }
});

it("only offers a recent scheduled success for a movable, recurring routine on this bot", () => {
  const match = (r = {}, task = {}, b = {}) => completedRoutine({
    routineRuns: [{ ...run, ...r }], routines: [{ ...routine, ...task }], bots: [{ ...bot, ...b }],
  } as never, bot.id, run.id, Date.now());
  expect(match()).toBe(routine.id);
  for (const r of [{ status: "failed" }, { status: "running" }, { manual: true }, { triggerSource: "event" }, { finishedAt: Date.now() - 25 * HOUR }, { botId: "other" }]) expect(match(r)).toBeUndefined();
  for (const task of [{ schedule: { type: "once" } }, { enabled: false }, { attachments: [{}] }, { computer: "local" }, { useLentComputer: true }, { readOnly: true }, { botIds: ["a", "b"] }]) expect(match({}, task)).toBeUndefined();
  for (const b of [{ busy: true }, { defaultBot: true }, { movedTo: "cloud" }]) expect(match({}, {}, b)).toBeUndefined();
});
