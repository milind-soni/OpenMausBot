// @vitest-environment happy-dom
import { act, createElement as h, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBotListDrawer, useFocusPastList, type DrawerPlace } from "./use-bot-list-drawer";

const START: DrawerPlace = { selectedId: "scout", botThread: "private", groupThread: undefined, view: "chat", pluginsOpen: false, settingsOpen: false };

let root: Root;
let container: HTMLElement;

/** The app's wiring: the menu button, and the list with a conversation row and the "Just me / Team" switch. */
function Shell({ place }: { place: DrawerPlace }) {
  const drawer = useBotListDrawer(place);
  return h("div", { onClickCapture: drawer.open ? drawer.noteAction : undefined, onKeyDownCapture: drawer.open ? drawer.noteAction : undefined },
    h("button", { "aria-label": "Open bot list", "aria-expanded": drawer.open, onClick: drawer.show }),
    h("aside", { "data-back-steps": drawer.backSteps },
      h("div", { "data-team-side": "me" }, h("button", { "data-option": "team" })),
      h("button", { "data-row": "thread" }),
      h("button", { "data-row": "close", onClick: drawer.hide }),
      h("button", { "data-row": "leave", onClick: drawer.leave })),
    h("button", { "data-back": "", onClick: drawer.back }));
}

const show = (place: DrawerPlace) => act(async () => root.render(h(Shell, { place })));
const press = (selector: string) => act(async () => container.querySelector<HTMLElement>(selector)!.click());
const backSteps = () => Number(container.querySelector("aside")!.getAttribute("data-back-steps"));
const expanded = () => container.querySelector('[aria-label="Open bot list"]')!.getAttribute("aria-expanded");

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await show(START);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("opens from the menu button and says so", async () => {
  expect(expanded()).toBe("false");
  await press('[aria-label="Open bot list"]');
  expect(expanded()).toBe("true");
  await press('[data-row="close"]');
  expect(expanded()).toBe("false");
});

it("blurs the focused field when the list opens so the on-screen keyboard closes", async () => {
  const field = document.createElement("textarea");
  document.body.append(field);
  field.focus();
  expect(document.activeElement).toBe(field);
  await press('[aria-label="Open bot list"]');
  expect(document.activeElement).not.toBe(field);
  expect(expanded()).toBe("true");
  field.remove();
});

it("keeps focus on the menu button when a keyboard user opens the list", async () => {
  const button = container.querySelector<HTMLButtonElement>('[aria-label="Open bot list"]')!;
  button.focus();
  expect(document.activeElement).toBe(button);
  await press('[aria-label="Open bot list"]');
  expect(document.activeElement).toBe(button);
  expect(expanded()).toBe("true");
});

it("stays open while the conversation under it changes by itself, as it does when the app starts", async () => {
  await press('[aria-label="Open bot list"]');
  await show({ ...START, botThread: "shared" });
  expect(expanded(), "the app opened the shared chat").toBe("true");
  await show({ ...START, botThread: "private" });
  expect(expanded(), "and went back to the person's own").toBe("true");
  await show({ ...START, selectedId: "room", botThread: undefined, groupThread: "room-1" });
  await press('[aria-label="Open bot list"]');
  await show({ ...START, selectedId: "room", botThread: undefined, groupThread: "room-2" });
  expect(expanded(), "a group chat's conversation too").toBe("true");
});

it("closes when a conversation the person picked in the list comes on screen", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-row="thread"]');
  expect(expanded(), "still open while the switch is on its way").toBe("true");
  await show({ ...START, botThread: "picked" });
  expect(expanded()).toBe("false");
});

it("closes for a conversation picked with the keyboard", async () => {
  await press('[aria-label="Open bot list"]');
  await act(async () => { container.querySelector('[data-row="thread"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await show({ ...START, botThread: "picked" });
  expect(expanded()).toBe("false");
});

it("stays open after the Just me / Team switch, which only changes what the list shows", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-option="team"]');
  await show({ ...START, botThread: "shared" });
  expect(expanded()).toBe("true");
});

it("forgets an earlier pick each time it opens", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-row="thread"]');
  await show({ ...START, botThread: "picked" });
  await press('[aria-label="Open bot list"]');
  await show({ ...START, botThread: "shared" });
  expect(expanded()).toBe("true");
});

it.each([
  ["another chat", { selectedId: "other" }],
  ["another page", { view: "routines" }],
  ["the apps page", { pluginsOpen: true }],
  ["a bot's settings", { settingsOpen: true }],
] as const)("closes when the person goes to %s, however they got there", async (_where, change) => {
  await press('[aria-label="Open bot list"]');
  await show({ ...START, ...change });
  expect(expanded()).toBe("false");
});

it("gives back nothing to do on the chat the app opened with", () => {
  expect(backSteps()).toBe(0);
});

it("closes the list opened from the menu with one step back", async () => {
  await press('[aria-label="Open bot list"]');
  expect(backSteps()).toBe(1);
  await press("[data-back]");
  expect(expanded()).toBe("false");
  expect(backSteps(), "back again leaves the app").toBe(0);
});

it("goes back from a chat picked in the list to the list, and from there out of the app", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-row="thread"]');
  await show({ ...START, botThread: "picked" });
  expect(expanded()).toBe("false");
  expect(backSteps(), "the picked chat goes back to the list").toBe(1);
  await press("[data-back]");
  expect(expanded()).toBe("true");
  expect(backSteps(), "the list is the first screen now").toBe(0);
});

it("counts the list opened over a picked chat as one more step", async () => {
  await show({ ...START, selectedId: "other" });
  await press('[aria-label="Open bot list"]');
  await show({ ...START, selectedId: "picked" });
  await press('[aria-label="Open bot list"]');
  expect(backSteps()).toBe(2);
  await press("[data-back]");
  expect(expanded(), "first back shows the picked chat").toBe("false");
  expect(backSteps()).toBe(1);
});

it("keeps no step when the list is closed without going anywhere", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-row="close"]');
  expect(backSteps()).toBe(0);
});

it("comes back from the apps page reached from the list, and stays open as the page closes", async () => {
  await press('[aria-label="Open bot list"]');
  await show({ ...START, pluginsOpen: true });
  expect(backSteps()).toBe(1);
  await press("[data-back]");
  await show(START);
  expect(expanded(), "closing the apps page is not going somewhere").toBe("true");
});

it("comes back from something picked in the list that changes nothing under it", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-row="leave"]');
  expect(expanded()).toBe("false");
  expect(backSteps()).toBe(1);
  await press("[data-back]");
  expect(expanded()).toBe("true");
  expect(backSteps(), "and from there out of the app").toBe(0);
});

it("moves focus from the closing list to its button, and leaves alone what took it", async () => {
  function Focused({ covering, taken }: { covering: boolean; taken?: boolean }) {
    const button = useRef<HTMLButtonElement>(null);
    useFocusPastList(covering, button);
    return h("div", null, h("aside", { "data-team-sidebar": "" }, h("button", { id: "row" })), h("button", { id: "list", ref: button }), h("input", { id: "field", key: String(taken), autoFocus: taken }));
  }
  const draw = (covering: boolean, taken?: boolean) => act(async () => root.render(h(Focused, { covering, taken })));
  await draw(false);
  expect(document.activeElement, "nothing moves as the app starts").toBe(document.body);
  await draw(true);
  document.getElementById("row")!.focus();
  await draw(false);
  expect(document.activeElement?.id).toBe("list");
  await draw(true);
  document.getElementById("row")!.focus();
  await draw(false, true);
  expect(document.activeElement?.id).toBe("field");
});
