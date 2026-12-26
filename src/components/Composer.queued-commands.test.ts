// @vitest-environment happy-dom
// A queued command waits for a turn of its own: Steer takes the messages beside it, and alone it offers to stop the turn.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), queued: [] as Array<{ queueId: string; text: string }> }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: {
      ...original.initialState,
      bots: [bot],
      pendingQueued: { "bot-thread": fixture.queued },
      instances: [{ instanceId: "engine", driverKind: "claudeAgent", displayName: "Claude", capabilities: { queueing: true, agentsMcp: true, steerImages: false } }],
    },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "bot", threadId: "bot-thread", name: "Atlas", title: "", description: "",
  color: "purple", notifications: false, unread: false, busy: true, messages: [], approvalMode: "ask",
  modelSelection: { instanceId: "engine", model: "fake" },
};
const command = { queueId: "q-command", text: "/swarm compare three shops" };
const picture = { queueId: "q-picture", text: 'like this\n\n<attached-image path="/a/b.png" name="b.png" />' };
const ordinary = { queueId: "q-ordinary", text: "use euros" };

let root: Root;
let container: HTMLDivElement;
const render = (...queued: Array<typeof command>) => {
  fixture.queued = queued;
  flushSync(() => root.render(createElement(Composer, { bot })));
};
const press = (label: string) => {
  const button = [...container.querySelectorAll("button")].find((entry) => entry.textContent === label);
  expect(button, label).toBeTruthy();
  flushSync(() => button!.click());
};
const actions = () => fixture.dispatch.mock.calls.map(([action]) => action as { type: string; queueId?: string; sendQueued?: true })
  .filter((action) => action.type === "steerQueued" || action.type === "interrupt").map(({ type, queueId, sendQueued }) => ({ type, ...(queueId ? { queueId } : {}), ...(sendQueued ? { sendQueued } : {}) }));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("steers the message beside a queued command", () => {
  render(command, ordinary);
  press("Steer");
  expect(actions()).toEqual([{ type: "steerQueued", queueId: ordinary.queueId }]);
});

it("offers to stop the turn when only a command waits", () => {
  render(command);
  press("Stop and send");
  expect(actions()).toEqual([{ type: "interrupt", sendQueued: true }]);
});

it("only stops with the plain Stop button while messages wait, and asks for nothing to be sent", () => {
  render(command, ordinary);
  const stop = container.querySelector<HTMLButtonElement>('button[data-composer-stop]')!;
  expect(stop.getAttribute("aria-label")).toBe("Stop this turn");
  flushSync(() => stop.click());
  expect(actions()).toEqual([{ type: "interrupt" }]);
});

it("ignores the second click of a double click on Steer, which would stop the turn", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    render(command, ordinary);
    press("Steer");
    const [steer] = fixture.dispatch.mock.calls.map(([action]) => action as { type: string; onSettled?: () => void }).filter((action) => action.type === "steerQueued");
    vi.setSystemTime(Date.now() + 3_000);
    render(command);
    flushSync(() => steer!.onSettled!());
    press("Stop and send");
    expect(actions()).toEqual([{ type: "steerQueued", queueId: ordinary.queueId }]);
    vi.setSystemTime(Date.now() + 1_500);
    press("Stop and send");
    expect(actions().at(-1)).toEqual({ type: "interrupt", sendQueued: true });
  } finally {
    vi.useRealTimers();
  }
});

it.each([["a command", [command]], ["a command and a picture the engine cannot take", [command, picture]]] as const)("does not stop the turn for %s when Enter is pressed again", (_what, queued) => {
  render();
  render(...queued);
  const input = container.querySelector("textarea")!;
  flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(actions()).toEqual([]);
});
