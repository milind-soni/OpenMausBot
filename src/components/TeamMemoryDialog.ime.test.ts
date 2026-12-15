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

  it("still saves on a plain Enter", async () => {
    const detail = await openEditForm();
    const event = press(detail, { key: "Enter" });
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(patched()).toBe(true));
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

  it("still creates the entry on a plain Enter", async () => {
    const { detail } = await openAddForm();
    press(detail, { key: "Enter" });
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
