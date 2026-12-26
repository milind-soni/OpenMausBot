import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  botCycleStep,
  filterShortcutGroups,
  isDictationToggle,
  isFocusComposerShortcut,
  isSidebarToggle,
  panelShortcut,
  SHORTCUT_GROUPS,
  shortcutGroupsFor,
  shouldOpenKeyboardShortcuts,
  shortcutKeysForPlatform,
  shortcutDescription,
  viewHistoryStep,
} from "./keyboard-shortcuts";
import { setLocale } from "./i18n";

class Target extends EventTarget {
  constructor(readonly selector: string | null = null, readonly isContentEditable = false) { super(); }
  closest(selectors: string) { return this.selector && selectors.split(", ").includes(this.selector) ? this : null; }
}

import { en } from "@/locales";

afterEach(() => setLocale("en"));

describe("keyboard-shortcuts", () => {
  it("localizes the follow-up shortcut without changing its English description", () => {
    const items = SHORTCUT_GROUPS.flatMap((group) => group.items);
    const followUp = items.find((item) => item.id === "send-follow-up")!;
    expect(shortcutDescription(followUp)).toBe(followUp.description);
    setLocale("pt-br");
    expect(shortcutDescription(followUp)).toBe("Enquanto um bot trabalha: colocar na fila em vez de enviar agora, ou o contrário");
    expect(shortcutDescription(items.find((item) => item.id === "toggle-sidebar")!)).toBe("Recolher ou expandir a barra lateral");
  });

  it("keeps an uncatalogued shortcut's own description", () => {
    setLocale("pt-br");
    expect(shortcutDescription({ id: "future-shortcut", description: "Future action", macKeys: [], winKeys: [] })).toBe("Future action");
  });

  it("lists ⌘\\ or Ctrl+\\ for collapsing the sidebar, and matches only that chord", () => {
    const item = SHORTCUT_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === "toggle-sidebar")!;
    expect(item).toMatchObject({ description: "Collapse or expand the sidebar", macKeys: ["⌘", "\\"], winKeys: ["Ctrl", "\\"] });
    const chord = { key: "\\", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
    expect(isSidebarToggle(chord)).toBe(true);
    expect(isSidebarToggle({ ...chord, metaKey: false, ctrlKey: true })).toBe(true);
    expect(isSidebarToggle({ ...chord, metaKey: false })).toBe(false);
    expect(isSidebarToggle({ ...chord, shiftKey: true })).toBe(false);
    expect(isSidebarToggle({ ...chord, defaultPrevented: true })).toBe(false);
    expect(isSidebarToggle({ ...chord, isComposing: true })).toBe(false);
  });

  it("ignores ⌘\\ and Ctrl+\\ while a modal dialog is open or focus is inside a dialog", () => {
    const chord = { key: "\\", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, isComposing: false };
    vi.stubGlobal("Element", Target);
    try {
      for (const selector of ["dialog", "[role=dialog]", "[role=alertdialog]"]) {
        const target = new Target(selector);
        expect(isSidebarToggle({ ...chord, target })).toBe(false);
        expect(isSidebarToggle({ ...chord, metaKey: false, ctrlKey: true, target })).toBe(false);
      }
      vi.stubGlobal("document", {
        querySelector: (selector: string) => selector.includes('aria-modal="true"') ? new Target("[role=dialog]") : null,
      });
      expect(isSidebarToggle({ ...chord, target: new Target() })).toBe(false);
      expect(isSidebarToggle({ ...chord, metaKey: false, ctrlKey: true, target: new Target() })).toBe(false);
      vi.stubGlobal("document", { querySelector: () => null });
      expect(isSidebarToggle({ ...chord, target: new Target() })).toBe(true);
      expect(isSidebarToggle({ ...chord, metaKey: false, ctrlKey: true, target: new Target() })).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists Start fresh with its chord and a catalogued description", () => {
    const item = SHORTCUT_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === "start-fresh")!;
    expect(item).toMatchObject({ macKeys: ["⌘", "⇧", "K"], winKeys: ["Ctrl", "Shift", "K"] });
    expect(Object.hasOwn(en, "shortcuts.start-fresh")).toBe(true);
    expect(shortcutDescription(item)).toBe("Start fresh in this conversation (keeps the messages)");
  });

  it("defines unique IDs and non-empty key lists for all shortcuts", () => {
    const ids = new Set<string>();

    for (const group of SHORTCUT_GROUPS) {
      expect(group.category.length).toBeGreaterThan(0);
      expect(group.items.length).toBeGreaterThan(0);

      for (const item of group.items) {
        expect(ids.has(item.id)).toBe(false);
        ids.add(item.id);

        expect(item.description.length).toBeGreaterThan(0);
        expect(item.macKeys.length).toBeGreaterThan(0);
        expect(item.winKeys.length).toBeGreaterThan(0);
      }
    }
  });

  it("resolves correct keys for Mac and Windows", () => {
    const sampleItem = {
      id: "test",
      description: "Test shortcut",
      macKeys: ["⌘", "K"],
      winKeys: ["Ctrl", "K"],
    };

    expect(shortcutKeysForPlatform(sampleItem, true)).toEqual(["⌘", "K"]);
    expect(shortcutKeysForPlatform(sampleItem, false)).toEqual(["Ctrl", "K"]);
  });

  it("filters shortcut groups by search query", () => {
    const all = filterShortcutGroups(SHORTCUT_GROUPS, "");
    expect(all.length).toBe(SHORTCUT_GROUPS.length);

    const nav = filterShortcutGroups(SHORTCUT_GROUPS, "palette");
    expect(nav.length).toBe(1);
    expect(nav[0]?.items[0]?.id).toBe("command-palette");

    const byKey = filterShortcutGroups(SHORTCUT_GROUPS, "Esc", true);
    expect(byKey.some((g) => g.items.some((i) => i.id === "close-panel"))).toBe(true);

    const empty = filterShortcutGroups(SHORTCUT_GROUPS, "nonexistent-query-12345");
    expect(empty.length).toBe(0);
  });

  it("lists the Live call chords", () => {
    const items = SHORTCUT_GROUPS.flatMap((group) => group.items);
    expect(items.find((item) => item.id === "live-call-mute")).toMatchObject({ macKeys: ["⌘", "⇧", "M"], winKeys: ["Ctrl", "Shift", "M"] });
    expect(items.find((item) => item.id === "live-call-hang-up")).toMatchObject({ macKeys: ["⌘", "⇧", "H"], winKeys: ["Ctrl", "Shift", "H"] });
  });

  it("draws the send and new-line rows from the send key choice", () => {
    const row = (groups: readonly typeof SHORTCUT_GROUPS[number][], id: string) => groups.flatMap((group) => group.items).find((item) => item.id === id)!;
    expect(shortcutGroupsFor("enter")).toBe(SHORTCUT_GROUPS);
    expect(row(SHORTCUT_GROUPS, "send-message")).toMatchObject({ macKeys: ["Return"], winKeys: ["Enter"] });
    expect(row(SHORTCUT_GROUPS, "new-line")).toMatchObject({ macKeys: ["⇧", "Return"], winKeys: ["Shift", "Enter"] });
    const shift = shortcutGroupsFor("shift-enter");
    expect(row(shift, "send-message")).toMatchObject({ macKeys: ["⇧", "Return"], winKeys: ["Shift", "Enter"] });
    expect(row(shift, "new-line")).toMatchObject({ macKeys: ["Return"], winKeys: ["Enter"] });
    const mod = shortcutGroupsFor("mod-enter");
    expect(row(mod, "send-message")).toMatchObject({ macKeys: ["⌘", "Return"], winKeys: ["Ctrl", "Enter"] });
    expect(row(mod, "new-line")).toMatchObject({ macKeys: ["Return"], winKeys: ["Enter"] });
    // The other of steer and queue: Ctrl/⌘ with the send key, so Shift joins it when Ctrl/⌘+Enter already sends.
    expect(row(SHORTCUT_GROUPS, "send-follow-up")).toMatchObject({ macKeys: ["⌘", "Return"], winKeys: ["Ctrl", "Enter"] });
    expect(row(shift, "send-follow-up")).toMatchObject({ macKeys: ["⌘", "Return"], winKeys: ["Ctrl", "Enter"] });
    expect(row(mod, "send-follow-up")).toMatchObject({ macKeys: ["⌘", "⇧", "Return"], winKeys: ["Ctrl", "Shift", "Enter"] });
    for (const groups of [shift, mod]) {
      expect(row(groups, "save-bulletin")).toBe(row(SHORTCUT_GROUPS, "save-bulletin"));
      expect(row(groups, "send-message").description).toBe("Send message");
      expect(groups.map((group) => group.items.map((item) => item.id))).toEqual(SHORTCUT_GROUPS.map((group) => group.items.map((item) => item.id)));
    }
  });

  it("lists previous/next in handler order and excludes pointer gestures", () => {
    const items = SHORTCUT_GROUPS.flatMap((group) => group.items);
    const switchBot = items.find((item) => item.id === "switch-bot")!;
    expect(switchBot.macKeys.at(-1)).toBe("[ / ]");
    expect(switchBot.winKeys.at(-1)).toBe("[ / ]");
    expect(items.some((item) => [...item.macKeys, ...item.winKeys].includes("Double-click"))).toBe(false);
  });
});

describe("keyboard shortcut opening guard", () => {
  const event = (key: string, overrides: Partial<KeyboardEvent> = {}) => ({
    key, target: new Target(), defaultPrevented: false, isComposing: false,
    metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...overrides,
  }) as KeyboardEvent;

  beforeEach(() => vi.stubGlobal("HTMLElement", Target));
  afterEach(() => vi.unstubAllGlobals());

  it("accepts help keys outside editing controls", () => {
    expect(shouldOpenKeyboardShortcuts(event("?", { shiftKey: true }))).toBe(true);
    expect(shouldOpenKeyboardShortcuts(event("/", { metaKey: true }))).toBe(true);
    expect(shouldOpenKeyboardShortcuts(event("/", { ctrlKey: true }))).toBe(true);
    expect(shouldOpenKeyboardShortcuts(event("/"))).toBe(false);
    expect(shouldOpenKeyboardShortcuts(event("k", { metaKey: true }))).toBe(false);
  });

  it.each(["input", "textarea", "select", "dialog", "[role=dialog]"])("does not open from %s", (selector) => {
    const target = new Target(selector);
    expect(shouldOpenKeyboardShortcuts(event("?", { target }))).toBe(false);
    expect(shouldOpenKeyboardShortcuts(event("/", { target, metaKey: true }))).toBe(false);
    expect(shouldOpenKeyboardShortcuts(event("/", { target, ctrlKey: true }))).toBe(false);
  });

  it("respects editable ancestors, composition, handled events, and extra modifiers", () => {
    for (const overrides of [
      { target: new Target(null, true) }, { isComposing: true },
      { defaultPrevented: true }, { altKey: true },
    ]) {
      expect(shouldOpenKeyboardShortcuts(event("?", overrides))).toBe(false);
      expect(shouldOpenKeyboardShortcuts(event("/", { metaKey: true, ...overrides }))).toBe(false);
    }
    expect(shouldOpenKeyboardShortcuts(event("?", { ctrlKey: true }))).toBe(false);
    expect(shouldOpenKeyboardShortcuts(event("/", { metaKey: true, shiftKey: true }))).toBe(false);
  });
});

describe("botCycleStep", () => {
  it("steps forward on ] and back on [, as macOS reports them with ⌘⇧", () => {
    expect(botCycleStep({ key: "]" })).toBe(1);
    expect(botCycleStep({ key: "[" })).toBe(-1);
  });

  it("also steps on } and {, which Ctrl+Shift reports on Windows and Linux", () => {
    expect(botCycleStep({ key: "}" })).toBe(1);
    expect(botCycleStep({ key: "{" })).toBe(-1);
  });

  it("ignores other keys", () => {
    expect(botCycleStep({ key: "+" })).toBeNull();
    expect(botCycleStep({ key: "1" })).toBeNull();
  });

  describe("viewHistoryStep", () => {
    const key = (init: Partial<KeyboardEvent>) => ({
      key: "[", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, isComposing: false, ...init,
    });

    it("is ⌘[ / ⌘] on macOS and Ctrl+[ / Ctrl+] elsewhere", () => {
      expect(viewHistoryStep(key({ metaKey: true }), true)).toBe(-1);
      expect(viewHistoryStep(key({ key: "]", metaKey: true }), true)).toBe(1);
      expect(viewHistoryStep(key({ ctrlKey: true }), false)).toBe(-1);
      expect(viewHistoryStep(key({ key: "]", ctrlKey: true }), false)).toBe(1);
    });

    it("leaves ⌘⇧[ (switch bot), other modifiers, other keys and handled keys alone", () => {
      expect(viewHistoryStep(key({ metaKey: true, shiftKey: true }), true)).toBeNull();
      expect(viewHistoryStep(key({ ctrlKey: true }), true)).toBeNull();
      expect(viewHistoryStep(key({ metaKey: true }), false)).toBeNull();
      expect(viewHistoryStep(key({ metaKey: true, altKey: true }), true)).toBeNull();
      expect(viewHistoryStep(key({}), true)).toBeNull();
      expect(viewHistoryStep(key({ key: "p", metaKey: true }), true)).toBeNull();
      expect(viewHistoryStep(key({ metaKey: true, defaultPrevented: true }), true)).toBeNull();
      expect(viewHistoryStep(key({ metaKey: true, isComposing: true }), true)).toBeNull();
    });

    it("consumes the shortcut without navigating while a modal dialog is open or focus is inside a dialog", () => {
      vi.stubGlobal("Element", Target);
      try {
        for (const selector of ["dialog", "[role=dialog]", "[role=alertdialog]"]) {
          const target = new Target(selector);
          expect(viewHistoryStep(key({ metaKey: true, target }), true)).toBe(0);
          expect(viewHistoryStep(key({ key: "]", metaKey: true, target }), true)).toBe(0);
          expect(viewHistoryStep(key({ ctrlKey: true, target }), false)).toBe(0);
        }
        vi.stubGlobal("document", {
          querySelector: (selector: string) => selector.includes('aria-modal="true"') ? new Target("[role=dialog]") : null,
        });
        expect(viewHistoryStep(key({ metaKey: true, target: new Target() }), true)).toBe(0);
        expect(viewHistoryStep(key({ key: "]", ctrlKey: true, target: new Target() }), false)).toBe(0);
        vi.stubGlobal("document", { querySelector: () => null });
        expect(viewHistoryStep(key({ metaKey: true, target: new Target() }), true)).toBe(-1);
        expect(viewHistoryStep(key({ key: "]", ctrlKey: true, target: new Target() }), false)).toBe(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("isDictationToggle", () => {
    const key = (init: Partial<KeyboardEvent>) => ({
      key: "d", code: "KeyD", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
      defaultPrevented: false, isComposing: false, ...init,
    });

    it("is ⌘D on macOS and Ctrl+D elsewhere", () => {
      expect(isDictationToggle(key({ metaKey: true }), true)).toBe(true);
      expect(isDictationToggle(key({ ctrlKey: true }), false)).toBe(true);
      expect(isDictationToggle(key({ key: "D", metaKey: true }), true)).toBe(true);
    });

    it("leaves Ctrl+D on macOS to the text field and the Windows key alone elsewhere", () => {
      expect(isDictationToggle(key({ ctrlKey: true }), true)).toBe(false);
      expect(isDictationToggle(key({ metaKey: true }), false)).toBe(false);
      expect(isDictationToggle(key({ metaKey: true, ctrlKey: true }), true)).toBe(false);
    });

    it("ignores Shift, Option/Alt, plain D, input-method composition and handled keys", () => {
      expect(isDictationToggle(key({}), true)).toBe(false);
      expect(isDictationToggle(key({ metaKey: true, shiftKey: true }), true)).toBe(false);
      expect(isDictationToggle(key({ ctrlKey: true, altKey: true }), false)).toBe(false);
      expect(isDictationToggle(key({ metaKey: true, isComposing: true }), true)).toBe(false);
      expect(isDictationToggle(key({ metaKey: true, defaultPrevented: true }), true)).toBe(false);
    });

    it("uses the physical key only when the layout types no Latin letter there", () => {
      expect(isDictationToggle(key({ key: "в", metaKey: true }), true)).toBe(true);
      expect(isDictationToggle(key({ key: "e", metaKey: true }), true)).toBe(false);
      expect(isDictationToggle(key({ key: "d", code: "KeyH", metaKey: true }), true)).toBe(true);
    });

    it("is listed in the shortcuts sheet", () => {
      const item = SHORTCUT_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === "dictation-toggle")!;
      expect(shortcutKeysForPlatform(item, true)).toEqual(["⌘", "D"]);
      expect(shortcutKeysForPlatform(item, false)).toEqual(["Ctrl", "D"]);
      expect(shortcutDescription(item)).toBe("Start or stop dictation");
    });
  });
});

describe("isFocusComposerShortcut", () => {
  beforeEach(() => vi.stubGlobal("HTMLElement", Target));
  afterEach(() => vi.unstubAllGlobals());

  const key = (init: Partial<KeyboardEvent>) => ({
    key: "l", target: new Target(), metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    defaultPrevented: false, isComposing: false, ...init,
  });

  it("is ⌘L on macOS and Ctrl+L elsewhere, listed in the sheet", () => {
    expect(isFocusComposerShortcut(key({ metaKey: true }))).toBe(true);
    expect(isFocusComposerShortcut(key({ ctrlKey: true }))).toBe(true);
    const item = SHORTCUT_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === "focus-composer")!;
    expect(shortcutKeysForPlatform(item, true)).toEqual(["⌘", "L"]);
    expect(shortcutKeysForPlatform(item, false)).toEqual(["Ctrl", "L"]);
    expect(shortcutDescription(item)).toBe("Focus chat input");
  });

  it("ignores plain L, extra modifiers, composition, handled keys, and dialogs", () => {
    expect(isFocusComposerShortcut(key({}))).toBe(false);
    expect(isFocusComposerShortcut(key({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isFocusComposerShortcut(key({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(isFocusComposerShortcut(key({ metaKey: true, isComposing: true }))).toBe(false);
    expect(isFocusComposerShortcut(key({ metaKey: true, defaultPrevented: true }))).toBe(false);
    expect(isFocusComposerShortcut(key({ metaKey: true, target: new Target("dialog") }))).toBe(false);
    expect(isFocusComposerShortcut(key({ metaKey: true, target: new Target(null, true) }))).toBe(false);
  });
});

describe("panelShortcut", () => {
  const chord = (over: Partial<KeyboardEvent> = {}) =>
    ({ key: "E", code: "KeyE", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, defaultPrevented: false, isComposing: false, ...over });

  it("is ⌘⇧E for the Inbox and ⌘⇧Y for notifications, with Ctrl off macOS", () => {
    expect(panelShortcut(chord(), true)).toBe("inbox");
    expect(panelShortcut(chord({ key: "y", code: "KeyY" }), true)).toBe("notifications");
    expect(panelShortcut(chord({ metaKey: false, ctrlKey: true }), false)).toBe("inbox");
    expect(panelShortcut(chord({ key: "Y", code: "KeyY", metaKey: false, ctrlKey: true }), false)).toBe("notifications");
  });

  it("goes by the typed letter, and by the physical key only on a layout of another script", () => {
    expect(panelShortcut(chord({ key: "У", code: "KeyE" }), true)).toBe("inbox");
    expect(panelShortcut(chord({ key: "Н", code: "KeyY" }), true)).toBe("notifications");
    expect(panelShortcut(chord({ key: "\u064F", code: "KeyE" }), true)).toBe("inbox");
    expect(panelShortcut(chord({ key: "E", code: "KeyD" }), true)).toBe("inbox");
    expect(panelShortcut(chord({ key: ">", code: "KeyE" }), true)).toBeNull();
    expect(panelShortcut(chord({ key: "F", code: "KeyY" }), true)).toBeNull();
  });

  it("ignores other modifiers and keys, composition, and a handled event", () => {
    for (const over of [{ shiftKey: false }, { altKey: true }, { ctrlKey: true }, { metaKey: false }, { metaKey: false, ctrlKey: true }, { key: "K", code: "KeyK" }, { isComposing: true }, { defaultPrevented: true }])
      expect(panelShortcut(chord(over), true)).toBeNull();
    expect(panelShortcut(chord(), false)).toBeNull();
  });

  it("lists both, catalogued, on chords nothing else in the sheet uses", () => {
    const items = shortcutGroupsFor("enter").flatMap((group) => group.items);
    expect(items.find((item) => item.id === "toggle-inbox")).toMatchObject({ macKeys: ["⌘", "⇧", "E"], winKeys: ["Ctrl", "Shift", "E"], description: en["shortcuts.toggle-inbox"] });
    expect(items.find((item) => item.id === "toggle-notifications")).toMatchObject({ macKeys: ["⌘", "⇧", "Y"], winKeys: ["Ctrl", "Shift", "Y"], description: en["shortcuts.toggle-notifications"] });
    for (const keys of ["⌘⇧E", "⌘⇧Y"]) expect(items.filter((item) => item.macKeys.join("") === keys)).toHaveLength(1);
  });
});
