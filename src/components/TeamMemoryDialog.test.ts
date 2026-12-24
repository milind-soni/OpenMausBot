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
const entry = { id: "note", kind: "decision", name: "Colour", detail: "Green", aliases: [], status: "accepted", revision: "revision-one",
  source: { botId: "b", botName: "Editor", threadId: "t", at: 1 }, updatedAt: 1 };
beforeEach(() => {
  request.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });
async function render(onClose: () => void = () => undefined) {
  flushSync(() => root.render(createElement(TeamMemoryDialog, { section: "Editing", label: "Editing", onClose })));
  await vi.waitFor(() => expect(document.querySelector('[aria-label="Remove Colour"]')).not.toBeNull());
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((node) => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === label);
const click = (label: string) => flushSync(() => button(label)!.click());
const field = (label: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`select[aria-label="${label}"]`)
  ?? document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`);
function type(label: string, value: string) {
  const target = field(label)!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")!.set!;
  flushSync(() => {
    setter.call(target, value);
    target.dispatchEvent(new Event(target.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
const escape = (target: EventTarget = window) =>
  flushSync(() => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
const patches = () => request.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([, init]) => JSON.parse(init.body));

it("shows omitted notes as searchable and sends a revision when pinning", async () => {
  request.mockResolvedValue({ entries: [entry], loadedIds: [] });
  await render();
  expect(document.body.textContent).toContain("0 of 1 accepted notes load automatically");
  expect(document.body.textContent).toContain("Searchable");
  flushSync(() => document.querySelector<HTMLButtonElement>('[aria-label="Pin Colour"]')!.click());
  await vi.waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
  expect(JSON.parse(request.mock.calls.find(([, init]) => init?.method === "PATCH")![1].body)).toEqual({ pinned: true, expectedRevision: "revision-one" });
});

it("re-enables controls after refreshing a response without capacity data", async () => {
  let pinned = false;
  request.mockImplementation(async (_path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { pinned = true; return { entries: [{ ...entry, pinned }] }; }
    return { entries: [{ ...entry, pinned }], loadedIds: [entry.id] };
  });
  await render();
  flushSync(() => document.querySelector<HTMLButtonElement>('[aria-label="Pin Colour"]')!.click());
  await vi.waitFor(() => expect(request.mock.calls.length).toBe(3));
  await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[aria-label="Remove Colour"]')!.disabled).toBe(false));
});

it("restores a historical name even when its detail is unchanged", async () => {
  request.mockResolvedValue({ entries: [{ ...entry, history: [{ name: "Earlier colour", detail: entry.detail, at: 1 }] }], loadedIds: [entry.id] });
  await render();
  flushSync(() => [...document.querySelectorAll("button")].find(button => button.textContent === "Restore text")!.click());
  await vi.waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
  expect(JSON.parse(request.mock.calls.find(([, init]) => init?.method === "PATCH")![1].body))
    .toEqual({ name: "Earlier colour", detail: entry.detail, expectedRevision: entry.revision });
});

describe("editing a note", () => {
  const serve = (current: () => unknown[], onPatch: () => void = () => undefined) =>
    request.mockImplementation(async (_path: string, init?: RequestInit) => {
      if (init?.method === "PATCH") onPatch();
      return { entries: current(), loadedIds: [] };
    });

  it("shows the whole text and changes nothing until you press Save", async () => {
    const long = "A long note. ".repeat(30).trim();
    serve(() => [{ ...entry, detail: long }]);
    await render();
    expect(document.body.textContent).toContain(long);
    expect(document.querySelector('[role="dialog"] li input')).toBeNull();

    click("Edit Colour");
    expect(field("Detail")!.value).toBe(long);
    type("Detail", "Shorter");
    flushSync(() => field("Detail")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(patches()).toEqual([]);
  });

  it("starts typing at the end of the text", async () => {
    const select = vi.spyOn(HTMLTextAreaElement.prototype, "setSelectionRange");
    serve(() => [entry]);
    await render();
    click("Edit Colour");

    expect(document.activeElement).toBe(field("Detail"));
    expect(select).toHaveBeenCalledWith(entry.detail.length, entry.detail.length);
    select.mockRestore();
  });

  it("saves type, name and text together", async () => {
    serve(() => [entry]);
    await render();
    click("Edit Colour");
    type("Kind", "term");
    type("Name", "Shade");
    type("Detail", "Teal");
    click("Save");

    await vi.waitFor(() => expect(field("Detail")).toBeNull());
    expect(patches()).toEqual([{ kind: "term", name: "Shade", detail: "Teal", expectedRevision: "revision-one" }]);
  });

  it.each([
    ["Cancel", () => click("Cancel")],
    ["Escape", () => escape(field("Detail")!)],
  ])("drops the edit on %s and keeps the dialog open", async (_how, cancel) => {
    const onClose = vi.fn();
    serve(() => [entry]);
    await render(onClose);
    click("Edit Colour");
    type("Detail", "Teal");
    cancel();

    expect(field("Detail")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(patches()).toEqual([]);
  });

  it("keeps your text when someone else changed the note, and saves over it only when you press Save again", async () => {
    let current = entry;
    serve(() => [current], () => {
      if (current.revision === "revision-one") {
        current = { ...entry, detail: "Amber", revision: "revision-two" };
        throw new Error("This department memory changed. Reload it before saving or approving.");
      }
    });
    await render();
    click("Edit Colour");
    type("Detail", "Orange");
    click("Save");

    await vi.waitFor(() => expect(document.body.textContent).toContain("It now reads: Colour — Amber"));
    expect(field("Detail")!.value).toBe("Orange");
    click("Save");
    await vi.waitFor(() => expect(field("Detail")).toBeNull());
    expect(patches().map((patch) => patch.expectedRevision)).toEqual(["revision-one", "revision-two"]);
  });

  it("keeps your text when the note was removed meanwhile", async () => {
    let removed = false;
    serve(() => (removed ? [] : [entry]), () => {
      removed = true;
      throw new Error("no such entry");
    });
    await render();
    click("Edit Colour");
    type("Detail", "Orange");
    click("Save");

    await vi.waitFor(() => expect(document.body.textContent).toContain("This note was removed or replaced"));
    expect(field("Detail")!.value).toBe("Orange");
    expect(button("Save")!.disabled).toBe(true);
  });

  it("keeps the form and shows why when the server refuses", async () => {
    serve(() => [entry], () => {
      throw new Error("an entry with this kind and name already exists");
    });
    await render();
    click("Edit Colour");
    type("Name", "Audio");
    click("Save");

    await vi.waitFor(() => expect(document.body.textContent).toContain("an entry with this kind and name already exists"));
    expect(field("Name")!.value).toBe("Audio");
  });

  it("keeps your text while another note is pinned", async () => {
    const other = { ...entry, id: "other", name: "Audio" };
    serve(() => [entry, other]);
    await render();
    click("Edit Colour");
    type("Detail", "Orange");
    click("Pin Audio");

    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    expect(field("Detail")!.value).toBe("Orange");
  });

  it.each([
    ["Close department memory", () => click("Close department memory")],
    ["a click outside", () => flushSync(() => document.querySelector('[role="dialog"]')!.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))],
  ])("asks before %s throws away an unsaved edit", async (_how, close) => {
    const onClose = vi.fn();
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    window.confirm = confirm;
    serve(() => [entry]);
    await render(onClose);
    click("Edit Colour");
    type("Detail", "Orange");

    close();
    expect(onClose).not.toHaveBeenCalled();
    close();
    expect(onClose).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});

describe("while the page behind the dialog redraws", () => {
  const show = (onClose: () => void) =>
    flushSync(() => root.render(createElement(TeamMemoryDialog, { section: "Editing", label: "Editing", onClose })));

  it.each([
    ["a new entry", "Add an entry", "Name"],
    ["a note you are editing", "Edit Colour", "Detail"],
  ])("leaves the cursor in %s", async (_what, opener, label) => {
    request.mockResolvedValue({ entries: [entry], loadedIds: [entry.id] });
    await render();
    click(opener);
    const target = field(label)!;
    target.focus();
    show(() => undefined);
    await new Promise((resolve) => setTimeout(resolve));

    expect(document.activeElement).toBe(target);
  });

  it("closes through the newest handler on Escape", async () => {
    const [first, latest] = [vi.fn(), vi.fn()];
    request.mockResolvedValue({ entries: [entry], loadedIds: [entry.id] });
    await render(first);
    show(latest);
    escape();

    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
  });
});

describe("editing under pressure", () => {
  const other = { ...entry, id: "other", name: "Audio", detail: "Loud" };
  const held = () => {
    let release!: () => void;
    let current = [entry, other];
    request.mockImplementation(async (_path: string, init?: RequestInit) => {
      if (init?.method !== "PATCH") return { entries: current, loadedIds: [] };
      await new Promise<void>((resolve) => { release = resolve; });
      current = [{ ...entry, detail: "Teal", revision: "revision-two" }, other];
      return { entries: current, loadedIds: [] };
    });
    return async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve));
    };
  };
  const enter = () => flushSync(() => field("Detail")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })));

  it("ignores a second Enter while the save is running", async () => {
    const release = held();
    await render();
    click("Edit Colour");
    type("Detail", "Teal");
    enter();
    enter();
    await release();

    await vi.waitFor(() => expect(field("Detail")).toBeNull());
    expect(patches()).toHaveLength(1);
    expect(button("Edit Audio")!.disabled).toBe(false);
  });

  it("locks the form while saving, so nothing typed meanwhile is lost", async () => {
    const release = held();
    await render();
    click("Edit Colour");
    type("Detail", "Teal");
    click("Save");

    expect((field("Detail") as HTMLTextAreaElement).readOnly).toBe(true);
    expect((field("Name") as HTMLInputElement).readOnly).toBe(true);
    expect((field("Kind") as unknown as HTMLSelectElement).disabled).toBe(true);
    await release();
  });

  it("asks before another note's Edit throws your text away", async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    window.confirm = confirm;
    request.mockResolvedValue({ entries: [entry, other], loadedIds: [] });
    await render();
    click("Edit Colour");
    type("Detail", "Orange");

    click("Edit Audio");
    expect(field("Detail")!.value).toBe("Orange");
    click("Edit Audio");
    expect(field("Detail")!.value).toBe("Loud");
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("names the new type when only the type was changed by someone else, and still shows later errors", async () => {
    let current = entry;
    let attempts = 0;
    request.mockImplementation(async (_path: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        if (++attempts === 1) {
          current = { ...entry, kind: "term", revision: "revision-two" };
          throw new Error("This department memory changed. Reload it before saving or approving.");
        }
        throw new Error("an entry with this kind and name already exists");
      }
      return { entries: [current], loadedIds: [] };
    });
    await render();
    click("Edit Colour");
    type("Detail", "Orange");
    click("Save");
    await vi.waitFor(() => expect(document.body.textContent).toContain("It now reads: Term: Colour — Green"));

    click("Save");
    await vi.waitFor(() => expect(document.body.textContent).toContain("already exists"));
    expect(document.body.textContent).toContain("It now reads");
  });
});

const radio = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((node) => node.textContent?.trim() === label);
const puts = () => request.mock.calls.filter(([, init]) => init?.method === "PUT");

it("says whether bot notes wait for the person, and offers the choice", async () => {
  request.mockResolvedValue({ entries: [entry], loadedIds: [], review: true });
  await render();
  expect(radio("Ask me first")!.getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).toContain("Bot notes wait for your approval before they are shared.");
  expect(document.body.textContent).not.toContain("Bot notes are shared at once");
});

it("saves the choice and describes it", async () => {
  request.mockImplementation(async (_path: string, init?: { method?: string }) => init?.method === "PUT"
    ? { review: true } : { entries: [entry], loadedIds: [], review: false });
  await render();
  expect(radio("Share at once")!.getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).toContain("Bot notes are shared at once, with Undo in the chat.");
  flushSync(() => radio("Ask me first")!.click());
  await vi.waitFor(() => expect(radio("Ask me first")!.getAttribute("aria-checked")).toBe("true"));
  expect(puts().map(([path, init]) => [path, JSON.parse(init.body)])).toEqual([["/api/team-memory/review?section=Editing", { review: true }]]);
  expect(document.body.textContent).toContain("Bot notes wait for your approval before they are shared.");
});

it("shows no choice against a server that does not offer it", async () => {
  request.mockResolvedValue({ entries: [entry], loadedIds: [] });
  await render();
  expect(radio("Ask me first")).toBeUndefined();
});

it("claims neither rule about bot notes until it knows the setting", async () => {
  request.mockReturnValue(new Promise(() => {}));
  flushSync(() => root.render(createElement(TeamMemoryDialog, { section: "Editing", label: "Editing", onClose: () => undefined })));
  expect(document.body.textContent).not.toContain("Bot notes are shared at once");
  expect(document.body.textContent).not.toContain("Bot notes wait for your approval");
});
