// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/state/store", () => ({ api: request }));
import { TeamMemoryDialog } from "./TeamMemoryDialog";

let root: Root;
let host: HTMLDivElement;
const entry = {
  id: "note",
  kind: "decision",
  name: "Colour",
  detail: "Green",
  aliases: [],
  status: "accepted",
  revision: "revision-one",
  source: { botId: "b", botName: "Editor", threadId: "t", at: 1 },
  updatedAt: 1,
};

beforeEach(() => {
  request.mockReset();
  request.mockResolvedValue({ entries: [entry], loadedIds: [entry.id] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

async function mount() {
  const onClose = vi.fn();
  flushSync(() => root.render(createElement(TeamMemoryDialog, { section: "Editing", label: "Editing", onClose })));
  await vi.waitFor(() => expect(document.querySelector('[aria-label="Edit Colour"]')).not.toBeNull());
  return { onClose };
}

function type(input: HTMLElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
  flushSync(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

const IME = [
  { name: "composition", init: { isComposing: true } },
  { name: "IME key code", init: { keyCode: 229 } },
];

describe("editing a note with an input method", () => {
  async function openEditForm() {
    await mount();
    flushSync(() => document.querySelector<HTMLButtonElement>('[aria-label="Edit Colour"]')!.click());
    const detail = document.querySelector<HTMLTextAreaElement>('[aria-label="Detail"]')!;
    type(detail, "lvse fang'an");
    return detail;
  }
  const patched = () => request.mock.calls.some(([, init]) => init?.method === "PATCH");

  it.each(IME)("does not save on the Enter that belongs to the $name", async ({ init }) => {
    const detail = await openEditForm();
    press(detail, { key: "Enter", ...init });
    await Promise.resolve();
    await Promise.resolve();
    expect(patched()).toBe(false);
    expect(detail.value).toBe("lvse fang'an");
  });

  it("adds a line on Enter and Shift+Enter, and saves only on Cmd+Enter or Ctrl+Enter", async () => {
    const detail = await openEditForm();
    for (const init of [{}, { shiftKey: true }]) {
      const event = press(detail, { key: "Enter", ...init });
      expect(event.defaultPrevented).toBe(false);
    }
    await Promise.resolve();
    expect(patched()).toBe(false);
    const event = press(detail, { key: "Enter", ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(patched()).toBe(true));
  });

  it("saves on Cmd+Enter", async () => {
    const detail = await openEditForm();
    press(detail, { key: "Enter", metaKey: true });
    await vi.waitFor(() => expect(patched()).toBe(true));
  });

  it.each(IME)("does not save on the Cmd+Enter that belongs to the $name", async ({ init }) => {
    const detail = await openEditForm();
    press(detail, { key: "Enter", metaKey: true, ...init });
    await Promise.resolve();
    await Promise.resolve();
    expect(patched()).toBe(false);
  });

  it.each(IME)("does not drop the edit on the Escape that belongs to the $name", async ({ init }) => {
    const detail = await openEditForm();
    press(detail, { key: "Escape", ...init });
    expect(document.querySelector('[aria-label="Detail"]')).not.toBeNull();
  });
});

describe("adding an entry with an input method", () => {
  async function openAddForm() {
    await mount();
    const addEntry = [...document.querySelectorAll("button")].find((button) => (button.textContent ?? "").includes("Add an entry"));
    expect(addEntry).toBeTruthy();
    flushSync(() => addEntry!.click());
    const name = document.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
    const detail = document.querySelector<HTMLTextAreaElement>('[aria-label="Detail"]')!;
    type(name, "Palette");
    type(detail, "lvse fang'an");
    return { name, detail };
  }

  it.each(IME)("does not create the entry on the Enter that belongs to the $name", async ({ init }) => {
    const { detail } = await openAddForm();
    press(detail, { key: "Enter", ...init });
    await Promise.resolve();
    await Promise.resolve();
    expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(detail.value).toBe("lvse fang'an");
  });

  it("does not create the entry on a plain Enter, but on Cmd+Enter", async () => {
    const { detail } = await openAddForm();
    expect(press(detail, { key: "Enter" }).defaultPrevented).toBe(false);
    await Promise.resolve();
    expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    press(detail, { key: "Enter", metaKey: true });
    await vi.waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const sent = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(sent[0]).toBe("/api/team-memory?section=Editing");
    expect(JSON.parse(sent[1].body)).toEqual({ kind: "term", name: "Palette", detail: "lvse fang'an" });
  });
});

describe("closing the dialog with an input method", () => {
  it.each(IME)("does not close on the Escape that belongs to the $name", async ({ init }) => {
    const { onClose } = await mount();
    const event = press(window, { key: "Escape", ...init });
    expect(event.defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still closes on a plain Escape", async () => {
    const { onClose } = await mount();
    const event = press(window, { key: "Escape" });
    expect(event.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("showing a note with line breaks", () => {
  it("draws its lines, so a reviewer sees what they approve", async () => {
    request.mockResolvedValue({ entries: [{ ...entry, detail: "Line one\nLine two" }], loadedIds: [entry.id] });
    await mount();
    const shown = [...document.querySelectorAll(".whitespace-pre-wrap")].find((element) => element.textContent?.includes("Line one"));
    expect(shown?.textContent).toContain("Line one\nLine two");
  });

  it("draws the lines of a bot's proposal waiting for review as well", async () => {
    request.mockResolvedValue({ entries: [{ ...entry, status: "proposed", detail: "First\nSecond" }], loadedIds: [] });
    flushSync(() => root.render(createElement(TeamMemoryDialog, { section: "Editing", label: "Editing", onClose: vi.fn() })));
    await vi.waitFor(() => expect(document.body.textContent).toContain("First"));
    const shown = [...document.querySelectorAll(".whitespace-pre-wrap")].find((element) => element.textContent?.includes("First"));
    expect(shown?.textContent).toContain("First\nSecond");
  });

  it("draws the lines of an earlier version too", async () => {
    request.mockResolvedValue({ entries: [{ ...entry, history: [{ name: "Colour", detail: "Old one\nOld two", at: 1 }] }], loadedIds: [entry.id] });
    await mount();
    const shown = [...document.querySelectorAll("details div")].find((element) => element.textContent?.includes("Old one"));
    expect(shown?.className).toContain("whitespace-pre-wrap");
  });
});
