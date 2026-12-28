// @vitest-environment happy-dom
import { act, createElement as h, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeyboardShortcutsModal } from "@/components/KeyboardShortcutsModal";
import { TableDialog } from "@/components/RichTable";
import { replaceUrl } from "@/lib/replace-url";
import { useBackLayer } from "./use-back-layer";
import { useModalDialog } from "./use-modal-dialog";
import { PhoneBack, usePhoneBack } from "./use-phone-back";
import { usePopoverDismiss } from "./use-popover-dismiss";

let root: Root;
let container: HTMLElement;
let above = 0;
const back = vi.fn();

function Shell({ enabled, steps }: { enabled: boolean; steps: number }) {
  usePhoneBack(enabled, steps, back);
  return null;
}

/** Two open steps that close one at a time, as the app's panel and list do. */
function Stack() {
  const [steps, setSteps] = useState(2);
  usePhoneBack(true, steps, () => { back(); setSteps((open) => open - 1); });
  return h("output", null, steps);
}

const show = (enabled: boolean, steps: number) => act(async () => root.render(h(Shell, { enabled, steps })));
/** The browser's history: one state per entry, and where the page is now. */
let entries: unknown[] = [null];
const pop = () => act(async () => { window.dispatchEvent(new PopStateEvent("popstate", { state: entries[above] ?? null })); });
/** The phone's back button: the browser leaves the top entry, then tells the page. */
const pressBack = async () => {
  above = Math.max(0, above - 1);
  await pop();
};
/** The browser's Forward: back onto the entry above, if there is one. */
const pressForward = async () => {
  above = Math.min(entries.length - 1, above + 1);
  await pop();
};

beforeEach(async () => {
  above = 0;
  entries = [null];
  back.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(window.history, "state", "get").mockImplementation(() => entries[above] ?? null);
  vi.spyOn(window.history, "replaceState").mockImplementation((state: unknown) => { entries[above] = state; });
  vi.spyOn(window.history, "pushState").mockImplementation((state: unknown) => {
    above += 1;
    entries = [...entries.slice(0, above), state];
  });
  vi.spyOn(window.history, "go").mockImplementation((delta = 0) => {
    above = Math.max(0, above + delta);
    queueMicrotask(() => window.dispatchEvent(new PopStateEvent("popstate", { state: entries[above] ?? null })));
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps one entry per step on a phone, and a back press steps back once", async () => {
  await act(async () => root.render(h(Stack)));
  expect(above).toBe(2);
  await pressBack();
  expect(back).toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("1");
  expect(above, "the press used its own entry").toBe(1);
  await pressBack();
  expect(container.textContent).toBe("0");
  expect(above).toBe(0);
  expect(window.history.go, "no entry left over to take away").not.toHaveBeenCalled();
});

it("adds nothing and handles no back press on a wide layout", async () => {
  await show(false, 2);
  expect(window.history.pushState).not.toHaveBeenCalled();
  await pop();
  expect(back).not.toHaveBeenCalled();
});

it("takes the entry away when the step is closed in the app, without stepping back again", async () => {
  await show(true, 1);
  expect(above).toBe(1);
  await show(true, 0);
  expect(window.history.go).toHaveBeenCalledWith(-1);
  expect(above, "back from here leaves the app at once").toBe(0);
  expect(back, "the entry it took away is not a back press").not.toHaveBeenCalled();
});

it("puts the entry back when a press leaves the steps as they were", async () => {
  await show(true, 1);
  await pressBack();
  expect(back).toHaveBeenCalledTimes(1);
  expect(above).toBe(1);
});

it("takes every entry away when the window grows past the phone layout", async () => {
  await show(true, 2);
  await show(false, 2);
  expect(window.history.go).toHaveBeenCalledWith(-2);
  expect(above).toBe(0);
  await pop();
  expect(back).not.toHaveBeenCalled();
});

it("does not count Forward onto an entry it stepped back from as a back press", async () => {
  await act(async () => root.render(h(Stack)));
  await pressBack();
  expect(container.textContent).toBe("1");
  await pressForward();
  expect(back, "Forward is not a step back").toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("1");
  expect(above, "the entry Forward reached is taken away again").toBe(1);
  await pressBack();
  expect(back).toHaveBeenCalledTimes(2);
  expect(container.textContent, "the next back press still steps back").toBe("0");
});

it("still steps back once onto an entry whose state the app replaced", async () => {
  await act(async () => root.render(h(Stack)));
  entries[1] = null;
  await pressBack();
  expect(back).toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("1");
});

it("keeps its place when the app changes the address, so Forward after Back is still not a back press", async () => {
  await act(async () => root.render(h(Stack)));
  replaceUrl("/?lang=fr");
  await pressBack();
  expect(back).toHaveBeenCalledTimes(1);
  await pressForward();
  expect(back, "Forward onto the changed entry is not a step back").toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("1");
});

it("takes away the entries a reload kept when nothing is open after it", async () => {
  entries = [{ ombPhoneBack: 0 }, { ombPhoneBack: 1 }, { ombPhoneBack: 2 }];
  above = 2;
  await show(true, 0);
  expect(window.history.go).toHaveBeenCalledWith(-2);
  expect(above, "back from here leaves the app").toBe(0);
  expect(back).not.toHaveBeenCalled();
});

it("keeps the entries a reload kept when the same steps are open again", async () => {
  entries = [{ ombPhoneBack: 0 }, { ombPhoneBack: 1 }];
  above = 1;
  await show(true, 1);
  expect(window.history.pushState).not.toHaveBeenCalled();
  expect(window.history.go).not.toHaveBeenCalled();
});

it("leaves the entry its own step back lands on marked for the step opened again meanwhile", async () => {
  const settle: Array<() => void> = [];
  vi.mocked(window.history.go).mockImplementation((delta = 0) => {
    settle.push(() => {
      above = Math.max(0, above + delta);
      window.dispatchEvent(new PopStateEvent("popstate", { state: entries[above] ?? null }));
    });
  });
  await show(true, 1);
  await show(true, 0);
  await show(true, 1);
  await act(async () => { for (const step of settle.splice(0)) step(); });
  expect(entries[above], "the entry the page is on is the open step's").toEqual({ ombPhoneBack: 1 });
  await pressBack();
  expect(back).toHaveBeenCalledTimes(1);
});

it("adds the reopened step's entry again when its own step back lands below it", async () => {
  const settle: Array<() => void> = [];
  vi.mocked(window.history.go).mockImplementation((delta = 0) => {
    // The browser picks where the traversal lands when it starts, before the reopened step's entry is added.
    const target = Math.max(0, above + delta);
    settle.push(() => {
      above = target;
      window.dispatchEvent(new PopStateEvent("popstate", { state: entries[above] ?? null }));
    });
  });
  await show(true, 1);
  await show(true, 0);
  await show(true, 1);
  await act(async () => { for (const step of settle.splice(0)) step(); });
  expect(entries[above], "the page is on the open step's entry again").toEqual({ ombPhoneBack: 1 });
  await pressBack();
  expect(back, "back closes the open step instead of leaving the app").toHaveBeenCalledTimes(1);
});

function Menu({ onClose }: { onClose: () => void }) {
  const sheet = useRef<HTMLDivElement>(null);
  usePopoverDismiss(true, sheet, onClose);
  return h("div", { ref: sheet, "data-open": "menu" });
}

function Dialog({ onClose, menu }: { onClose: () => void; menu: boolean }) {
  const dialog = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useModalDialog(dialog, onClose);
  useEffect(() => setOpen(menu), [menu]);
  return h("div", { ref: dialog, tabIndex: -1, "data-open": "dialog" }, open && h(Menu, { onClose: () => setOpen(false) }));
}

function Column({ deep }: { deep: number }) {
  const [pages, setPages] = useState(deep);
  useBackLayer(pages, () => setPages((count) => count - 1));
  return h("div", { "data-open": `page ${pages}` });
}

/** A side column two pages deep, with a dialog over it that has a menu open. */
function Layers({ layered }: { layered: boolean }) {
  const [column, setColumn] = useState(false), [dialog, setDialog] = useState(false);
  return h("div", null,
    h("button", { onClick: () => { setColumn(true); setDialog(true); } }),
    h(PhoneBack, { enabled: true, layered, steps: column ? 1 : 0, onBack: () => { back(); setColumn(false); } }),
    column && h(Column, { deep: 2 }), dialog && h(Dialog, { menu: true, onClose: () => setDialog(false) }));
}

const open = () => [...container.querySelectorAll("[data-open]")].map((part) => part.getAttribute("data-open"));

it("steps back through what is open on top, last opened first, time and again, and leaves no step behind", async () => {
  await act(async () => root.render(h(Layers, { layered: true })));
  for (let round = 0; round < 3; round += 1) {
    await act(async () => container.querySelector("button")!.click());
    expect(open()).toEqual(["page 2", "dialog", "menu"]);
    expect(above).toBe(5);
    await pressBack();
    expect(open()).toEqual(["page 2", "dialog"]);
    await pressBack();
    expect(open()).toEqual(["page 2"]);
    await pressBack();
    expect(open()).toEqual(["page 1"]);
    await pressBack();
    expect(open()).toEqual(["page 0"]);
    await pressBack();
    expect(open()).toEqual([]);
    expect(above, "the next press leaves the app").toBe(0);
    await pressForward();
    expect(open(), "Forward opens nothing").toEqual([]);
    expect(above).toBe(0);
  }
  expect(back).toHaveBeenCalledTimes(3);
});

it("counts only the app's own steps where layers are not asked for", async () => {
  await act(async () => root.render(h(Layers, { layered: false })));
  await act(async () => container.querySelector("button")!.click());
  expect(above).toBe(1);
  await pressBack();
  expect(back).toHaveBeenCalledTimes(1);
  expect(open()).toEqual(["dialog", "menu"]);
});

it.each([
  ["a file or an enlarged table", (onClose: () => void) => h(TableDialog, { title: "notes.md", returnFocus: null, onClose, children: "One line." })],
  ["the keyboard shortcuts", (onClose: () => void) => h(KeyboardShortcutsModal, { open: true, onClose })],
])("closes %s first, and leaves the list under it closed", async (_name, dialog) => {
  function Screen() {
    const [shown, setShown] = useState(true);
    return h("div", null, h(PhoneBack, { enabled: true, layered: true, steps: 0, onBack: back }), shown && dialog(() => setShown(false)));
  }
  await act(async () => root.render(h(Screen)));
  expect(document.querySelector("dialog")).not.toBeNull();
  await pressBack();
  expect(document.querySelector("dialog")).toBeNull();
  expect(back).not.toHaveBeenCalled();
  expect(above, "the next press leaves the app").toBe(0);
});
