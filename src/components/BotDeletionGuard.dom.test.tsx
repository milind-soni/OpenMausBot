// @vitest-environment happy-dom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BotEditorStore, initialState, type Bot } from "@/state/store";
import { ArchivedBotsPanel, botConfirmProps } from "./ArchivedBotsPanel";
import { ConfirmDialog } from "./ConfirmDialog";

const week = 7 * 24 * 60 * 60 * 1000;
const bot = (id: string, createdAt?: number): Bot => ({
  id, threadId: id, createdAt, name: id, title: "", description: "", color: "green",
  hidden: true, notifications: true, unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
});
let root: Root, host: HTMLDivElement;
const remove = vi.fn();
const action = () => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].at(-1)!;
const advance = (ms: number) => flushSync(() => vi.advanceTimersByTime(ms));
function draw(target: Bot) {
  flushSync(() => root.render(<ConfirmDialog {...botConfirmProps({ kind: "delete", bot: target }, [target],
    { archive: vi.fn(), archiveInstead: vi.fn(), remove })} onCancel={() => root.render(null)} />));
}
function key(type: string, key: string, repeat = false) {
  flushSync(() => action().dispatchEvent(new KeyboardEvent(type, { key, repeat, bubbles: true })));
}
function pointer(type: string, x = 0) {
  flushSync(() => action().dispatchEvent(new PointerEvent(type, { pointerId: 3, button: 0, clientX: x, isPrimary: true, bubbles: true })));
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); remove.mockClear();
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); vi.useRealTimers(); });

it("preserves the ordinary confirmation for a new bot and switches at seven days even while open", () => {
  const target = bot("Atlas", Date.now() - week + 100);
  draw(target);
  expect(action().textContent).toBe("Delete");
  expect(document.body.textContent).not.toContain("Permanent bot deletion");
  action().click();
  expect(remove).toHaveBeenCalledExactlyOnceWith(target);
  advance(100);
  expect(action().textContent).toContain("Hold");
  expect(document.body.textContent).toContain("Permanent bot deletion");
  action().click();
  expect(remove).toHaveBeenCalledTimes(1);
});

it.each([undefined, NaN, -1])("requires a hold with an unknown creation time (%s)", (date) => {
  draw(bot("Atlas", date));
  expect(document.activeElement?.textContent).toBe("Cancel");
  expect(document.querySelector("h2")?.textContent).toBe("Delete Atlas forever?");
  expect(document.querySelector("#confirm-dialog-warning")?.textContent).toContain("all saved memories");
  expect(action().textContent).toContain("Hold");
});

it("ignores clicks, short and interrupted presses and commits only once on a full pointer release", () => {
  draw(bot("Atlas", Date.now() - week));
  action().click();
  pointer("pointerdown"); advance(1999); pointer("pointerup");
  for (const interrupt of ["pointermove", "pointercancel", "lostpointercapture"]) {
    pointer("pointerdown"); pointer(interrupt, 500); advance(2000); pointer("pointerup");
  }
  pointer("pointerdown"); advance(2000);
  expect(remove).not.toHaveBeenCalled();
  pointer("pointerup"); action().click();
  expect(remove).toHaveBeenCalledTimes(1);
});

it.each(["Enter", " "])("requires an uninterrupted keyboard hold (%s) for the same target", (buttonKey) => {
  draw(bot("Atlas")); action().focus();
  key("keydown", buttonKey); advance(500); key("keyup", buttonKey);
  key("keydown", buttonKey); action().blur(); advance(2000); key("keyup", buttonKey);
  key("keydown", buttonKey); advance(2000); draw(bot("Juniper")); key("keyup", buttonKey);
  expect(remove).not.toHaveBeenCalled();
  key("keydown", buttonKey); advance(1500); key("keydown", buttonKey, true); advance(500); key("keyup", buttonKey);
  expect(remove).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "Juniper" }));
});

it("holds a mixed-age archive batch and never includes a bot archived after the dialog opened", () => {
  const dispatch = vi.fn(), bots = [bot("Atlas", Date.now()), bot("Juniper", Date.now() - week)];
  function archive(list: Bot[]) {
    flushSync(() => root.render(<BotEditorStore value={{ state: { ...initialState, bots: list }, dispatch,
      flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }}>
      <ArchivedBotsPanel bots={list} onClose={() => {}} onRestored={() => {}} />
    </BotEditorStore>));
  }
  archive(bots);
  flushSync(() => [...document.querySelectorAll("button")].find((el) => el.textContent === "Delete all")!.click());
  expect(document.activeElement?.textContent).toBe("Cancel");
  expect(document.querySelector('[role="alertdialog"] h2')?.textContent).toContain("2 archived bots");
  archive([...bots, bot("Late")]);
  action().click();
  expect(dispatch).not.toHaveBeenCalled();
  pointer("pointerdown"); advance(2000); pointer("pointerup");
  expect(dispatch.mock.calls.map(([act]) => act.botId)).toEqual(["Atlas", "Juniper"]);
});
