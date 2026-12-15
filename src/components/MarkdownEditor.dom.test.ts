// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { MarkdownEditor, MarkdownView } from "./MarkdownEditor";

const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("@/lib/keyboard-shortcuts", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/keyboard-shortcuts")>(),
  isMacPlatform: () => platform.mac,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function Harness({ initial, onSave, disabled = false }: { initial: string; onSave?: () => void; disabled?: boolean }) {
  const [value, setValue] = useState(initial);
  return createElement(MarkdownEditor, { value, onChange: setValue, onSave, ariaLabel: "SKILL.md", disabled });
}

const textarea = () => host.querySelector<HTMLTextAreaElement>("textarea")!;
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const radio = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((el) => el.textContent === label)!;

function select(el: HTMLTextAreaElement, start: number, end: number): void {
  el.focus();
  el.setSelectionRange(start, end);
}

function keyDown(target: HTMLElement, key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean } = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key, metaKey: mods.meta ?? false, ctrlKey: mods.ctrl ?? false, shiftKey: mods.shift ?? false, bubbles: true, cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function mount(node: ReturnType<typeof createElement>): void {
  act(() => root.render(node));
}

describe("MarkdownEditor", () => {
  beforeEach(() => {
    platform.mac = false;
    setLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("offers every format as a named button in a labelled toolbar", () => {
    mount(createElement(Harness, { initial: "text" }));
    expect(host.querySelector(`[role="toolbar"]`)?.getAttribute("aria-label")).toBe(t("markdownEditor.toolbar"));
    for (const key of ["bold", "italic", "heading", "bulletList", "numberedList", "checklist", "link", "code"]) {
      expect(button(t(`markdownEditor.${key}` as "markdownEditor.bold")), key).not.toBeNull();
    }
    expect(textarea().getAttribute("aria-label")).toBe("SKILL.md");
  });

  it("wraps the selection in bold from the button and keeps the words selected", () => {
    mount(createElement(Harness, { initial: "make this strong" }));
    select(textarea(), 5, 9);
    act(() => button(t("markdownEditor.bold")).click());
    expect(textarea().value).toBe("make **this** strong");
    expect([textarea().selectionStart, textarea().selectionEnd]).toEqual([7, 11]);
  });

  it("turns the selected lines into a checklist and back", () => {
    mount(createElement(Harness, { initial: "one\ntwo" }));
    select(textarea(), 0, 7);
    act(() => button(t("markdownEditor.checklist")).click());
    expect(textarea().value).toBe("- [ ] one\n- [ ] two");
    act(() => button(t("markdownEditor.checklist")).click());
    expect(textarea().value).toBe("one\ntwo");
  });

  it("keeps the focus in the text when a toolbar button is pressed", () => {
    mount(createElement(Harness, { initial: "x" }));
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button(t("markdownEditor.bold")).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("formats with Ctrl or Cmd plus B and I, and saves with Ctrl or Cmd plus S", () => {
    const onSave = vi.fn();
    mount(createElement(Harness, { initial: "word", onSave }));
    select(textarea(), 0, 4);
    act(() => { keyDown(textarea(), "b", { ctrl: true }); });
    expect(textarea().value).toBe("**word**");
    select(textarea(), 2, 6);
    act(() => { keyDown(textarea(), "i", { ctrl: true }); });
    expect(textarea().value).toBe("***word***");
    let event!: KeyboardEvent;
    act(() => { event = keyDown(textarea(), "s", { meta: true }); });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("uses Cmd, not Ctrl, for formatting on a Mac, so Ctrl+B still moves back a character", () => {
    platform.mac = true;
    mount(createElement(Harness, { initial: "word" }));
    select(textarea(), 0, 4);
    let ctrl!: KeyboardEvent;
    act(() => { ctrl = keyDown(textarea(), "b", { ctrl: true }); });
    expect(textarea().value).toBe("word");
    expect(ctrl.defaultPrevented).toBe(false);
    act(() => { keyDown(textarea(), "b", { meta: true }); });
    expect(textarea().value).toBe("**word**");
  });

  it("uses Ctrl, not Cmd, elsewhere", () => {
    mount(createElement(Harness, { initial: "word" }));
    select(textarea(), 0, 4);
    act(() => { keyDown(textarea(), "b", { meta: true }); });
    expect(textarea().value).toBe("word");
  });

  it("leaves Shift combinations to the browser", () => {
    const onSave = vi.fn();
    mount(createElement(Harness, { initial: "word", onSave }));
    select(textarea(), 0, 4);
    let bold!: KeyboardEvent;
    let save!: KeyboardEvent;
    act(() => { bold = keyDown(textarea(), "b", { ctrl: true, shift: true }); });
    act(() => { save = keyDown(textarea(), "s", { ctrl: true, shift: true }); });
    expect(textarea().value).toBe("word");
    expect(onSave).not.toHaveBeenCalled();
    expect([bold.defaultPrevented, save.defaultPrevented]).toEqual([false, false]);
  });

  it("leaves other keys alone", () => {
    const onSave = vi.fn();
    mount(createElement(Harness, { initial: "word", onSave }));
    let event!: KeyboardEvent;
    act(() => { event = keyDown(textarea(), "s"); });
    expect(onSave).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("shows the text drawn as Markdown in Preview, and the text again in Edit", () => {
    mount(createElement(Harness, { initial: "# Title\n\nsome **bold** words" }));
    act(() => radio(t("markdownEditor.preview")).click());
    expect(textarea().hidden).toBe(true);
    expect(host.querySelector(".md-heading")?.textContent).toBe("Title");
    expect(host.querySelector("strong")?.textContent).toBe("bold");
    expect(host.querySelectorAll("button[aria-label]:not([disabled])").length).toBe(0);
    act(() => radio(t("markdownEditor.edit")).click());
    expect(textarea().value).toBe("# Title\n\nsome **bold** words");
  });

  it("saves with Ctrl+S from Preview too, and does not format the hidden text", () => {
    const onSave = vi.fn();
    mount(createElement(Harness, { initial: "word", onSave }));
    select(textarea(), 0, 4);
    act(() => radio(t("markdownEditor.preview")).click());
    let save!: KeyboardEvent;
    act(() => { keyDown(radio(t("markdownEditor.preview")), "b", { ctrl: true }); });
    act(() => { save = keyDown(radio(t("markdownEditor.preview")), "s", { ctrl: true }); });
    expect(textarea().value).toBe("word");
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(save.defaultPrevented).toBe(true);
  });

  it("keeps the selection when going to Preview and back", () => {
    mount(createElement(Harness, { initial: "some words to keep selected" }));
    select(textarea(), 5, 10);
    act(() => radio(t("markdownEditor.preview")).click());
    act(() => radio(t("markdownEditor.edit")).click());
    expect(textarea().hidden).toBe(false);
    expect([textarea().selectionStart, textarea().selectionEnd]).toEqual([5, 10]);
  });

  it("does not move the caret later when the parent ignored the change", () => {
    const Stubborn = ({ value }: { value: string }) => createElement(MarkdownEditor, { value, onChange: () => {}, ariaLabel: "x" });
    mount(createElement(Stubborn, { value: "make this strong" }));
    select(textarea(), 5, 9);
    act(() => button(t("markdownEditor.bold")).click());
    mount(createElement(Stubborn, { value: "make this strongZ" }));
    expect([textarea().selectionStart, textarea().selectionEnd]).not.toEqual([7, 11]);
  });

  it("says so when there is nothing to preview", () => {
    mount(createElement(Harness, { initial: "" }));
    act(() => radio(t("markdownEditor.preview")).click());
    expect(host.textContent).toContain(t("markdownEditor.emptyPreview"));
  });

  it("is read-only and has no live buttons while disabled", () => {
    mount(createElement(Harness, { initial: "x", disabled: true }));
    expect(textarea().readOnly).toBe(true);
    expect([...host.querySelectorAll("button")].every((el) => el.disabled)).toBe(true);
  });

  it("does not format while disabled", () => {
    mount(createElement(Harness, { initial: "word", disabled: true }));
    select(textarea(), 0, 4);
    act(() => { keyDown(textarea(), "b", { ctrl: true }); });
    expect(textarea().value).toBe("word");
  });
});

describe("MarkdownView", () => {
  beforeEach(() => {
    setLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("draws headings, lists and checklists", () => {
    mount(createElement(MarkdownView, { text: "# Title\n\n- one\n- [x] done\n\n1. first" }));
    expect(host.querySelector(".md-heading")?.textContent).toBe("Title");
    expect(host.querySelectorAll("li").length).toBe(3);
    expect(host.querySelector('input[type="checkbox"]')).not.toBeNull();
  });

  it("shows a very long text as it is, not drawn", () => {
    mount(createElement(MarkdownView, { text: `# Big\n${"x".repeat(200_001)}` }));
    expect(host.querySelector(".md-heading")).toBeNull();
    expect(host.querySelector("pre")?.textContent?.startsWith("# Big")).toBe(true);
  });

  it("shows a skill file's header as a code block, not as a rule and loose text", () => {
    mount(createElement(MarkdownView, { text: "---\nname: changelog\ndescription: Writes notes\n---\n# Changelog" }));
    expect(host.querySelector("hr")).toBeNull();
    expect(host.querySelector("pre")?.textContent).toContain("name: changelog");
    expect(host.querySelector(".md-heading")?.textContent).toBe("Changelog");
  });
});
