// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

vi.mock("@/state/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/api")>(), api: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots, selectedId: "atlas" }, dispatch: vi.fn() }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/components/ModelPicker", () => ({ ModelPicker: () => null, EffortRow: () => null }));

const bots: Bot[] = [{
  id: "atlas", threadId: "atlas-thread", name: "Atlas", title: "", description: "", color: "blue", notifications: false, unread: false, busy: false, messages: [], section: "",
  modelSelection: { instanceId: "claude", model: "fake" },
}];
const { EventEditor } = await import("@/components/RoutineCalendarPage");
const { WebhookEditor } = await import("@/components/WebhookTrigger");
const { NewAutomation } = await import("@/components/automations/NewAutomation");
const { Sheet } = await import("@/components/team/Sheet");
const { api } = await import("@/state/store");
const { DepartmentDefaultsDialog } = await import("@/components/DepartmentDefaultsDialog");
const { GrokMoveDialog } = await import("@/components/GrokMoveDialog");

const onClose = vi.fn();
const DIALOGS: Record<string, () => ReactElement> = {
  "the routine editor": () => createElement(EventEditor, { seed: { kind: "routine", at: Date.now() + 3_600_000, durationMinutes: 30, botIds: ["atlas"] }, bots, onClose, onSavedCall: vi.fn() }),
  "the webhook editor": () => createElement(WebhookEditor, { bots, onClose, onCredential: vi.fn() }),
  "New automation": () => createElement(NewAutomation, { onClose, onSetUpYourself: vi.fn() }),
  "a team sheet with an action": () => createElement(Sheet, { title: "New automation", onClose, action: { label: "Create", onPress: vi.fn() }, children: createElement("textarea") }),
  "a department's defaults": () => createElement(DepartmentDefaultsDialog, { section: "Sales", onClose }),
  "the move from Grok Bot": () => createElement(GrokMoveDialog, { onClose }),
};

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onClose.mockReset();
  vi.mocked(api).mockReset().mockResolvedValue({});
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const draw = (element: ReactElement) => act(async () => root.render(element));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const pressBeside = async () => {
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(async () => { dialog().parentElement!.dispatchEvent(press); });
  return { focusStays: press.defaultPrevented };
};
const write = (field: HTMLInputElement | HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("a press beside a dialog people write in", () => {
  it.each(Object.entries(DIALOGS))("closes %s while it is untouched, and keeps what was written", async (_name, element) => {
    await draw(element());
    await pressBeside();
    expect(onClose).toHaveBeenCalledTimes(1);

    const field = dialog().querySelector("textarea")!;
    await write(field, "Every Monday, collect the open invoices.");
    expect(await pressBeside()).toEqual({ focusStays: true });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog().querySelector("textarea")!.value).toBe("Every Monday, collect the open invoices.");

    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(2);
    const closer = [...dialog().querySelectorAll("button")].find((button) => /^(Close|Cancel)$/.test(button.getAttribute("aria-label") ?? button.textContent ?? ""))!;
    await act(async () => closer.click());
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("keeps the focus in a dialog that is saving, so Escape works again if the save fails", async () => {
    let fail!: (error: Error) => void;
    vi.mocked(api).mockImplementation(() => new Promise((_done, reject) => { fail = reject; }));
    await draw(createElement(DepartmentDefaultsDialog, { section: "Sales", onClose }));
    await act(async () => [...dialog().querySelectorAll("button")].find((button) => button.textContent === "Save")!.click());
    expect(api).toHaveBeenCalledTimes(1);
    expect(await pressBeside()).toEqual({ focusStays: true });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => fail(new Error("offline")));
    await act(async () => { dialog().querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("gives the focus back to where it was after a press beside it", async () => {
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    await draw(createElement(DepartmentDefaultsDialog, { section: "Sales", onClose: () => root.render(null) }));
    expect(dialog().contains(document.activeElement)).toBe(true);
    await pressBeside();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("still closes after a search, and a sheet that saves as it goes", async () => {
    await draw(createElement(Sheet, { title: "Add an app", onClose, action: { label: "Continue", onPress: vi.fn() }, children: createElement("input") }));
    await write(dialog().querySelector("input")!, "gmail");
    await pressBeside();
    expect(onClose).toHaveBeenCalledTimes(1);

    await draw(createElement(Sheet, { key: "saves", title: "For every bot", onClose, children: createElement("textarea") }));
    await write(dialog().querySelector("textarea")!, "Write in plain words.");
    await pressBeside();
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
