// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createElement, createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as store from "@/state/store";
import { SkillsFinderPage } from "./SkillsFinderPage";

vi.mock("./finder-api", async (original) => ({
  ...await original<typeof import("./finder-api")>(),
  readSkillFileApi: async () => "Original",
  fetchWorkspaceSkills: async () => ({
    skills: [{
      id: "ws:demo", name: "demo", description: "Demo", origin: "workspace", source: "Created here", sourceKind: "created",
      enabled: true, scope: { allBots: true, departments: [], bots: [] }, botOff: [], editable: true,
      readOnly: false, warnings: [], files: ["SKILL.md"], importedAt: "2026-01-01T00:00:00Z",
    }],
    computerLocations: [], linkedFolders: [], localAvailable: false,
  }),
}));

let root: Root | undefined;

function mount() {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  const dispatch = vi.fn();
  const held = vi.spyOn(store, "useStore");
  const hold = (change: Partial<store.AppState>) => held.mockReturnValue({
    state: { ...store.initialState, ...change }, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn(),
  } as unknown as ReturnType<typeof store.useStore>);
  hold({});
  const launcher = document.createElement("button");
  const host = document.createElement("div");
  document.body.append(launcher, host);
  launcher.focus();
  root = createRoot(host);
  const backRef = createRef<(leaving?: boolean) => void>();
  const draw = () => flushSync(() => root!.render(createElement(SkillsFinderPage, { backRef })));
  draw();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][data-skills-finder]')!;
  return { launcher, dialog, dispatch, backRef, now: (change: Partial<store.AppState>) => { hold(change); draw(); } };
}

function press(key: string, options: KeyboardEventInit = {}) {
  flushSync(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  });
}

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Skills Finder window", () => {
  it("keeps the current view and pending chat intact while browsing another bot", () => {
    const before = { ...store.initialState, newChat: { botId: "a", session: 1, held: [] } };
    const open = store.reducer(before, { type: "showSkills", botId: "b" });
    expect(open.skillsFinder?.botId).toBe("b");
    expect(open.newChat).toBe(before.newChat);
    expect(store.reducer(open, { type: "closeSkills" })).toEqual(before);
    const files = { ...store.initialState, activeView: "files" as const, filesSuggest: ["a"] };
    expect(store.reducer(files, { type: "showSkills" })).toMatchObject(files);
  });

  it("keeps history and preview controls out of the toolbar until useful", () => {
    const { dialog } = mount();
    const control = (name: string) => dialog.querySelector<HTMLButtonElement>(`header button[aria-label="${name}"]`);
    expect(control("Back")).toBeNull();
    expect(control("Forward")).toBeNull();
    expect(control("Toggle preview")).toBeNull();
    expect(dialog.querySelector('footer button[aria-label="Rescan skills"]')).toBeTruthy();
    flushSync(() => dialog.querySelector<HTMLButtonElement>('[data-finder-nav="root"]')!.click());
    expect(control("Back")).toBeTruthy();
    flushSync(() => control("Back")!.click());
    expect(control("Back")).toBeNull();
    expect(control("Forward")).toBeTruthy();
  });

  it("keeps the Add menu inside the dialog and returns focus on Escape", () => {
    const { dialog, dispatch } = mount();
    const add = dialog.querySelector<HTMLButtonElement>("[data-finder-add]")!;
    add.focus();
    flushSync(() => add.click());
    const items = dialog.querySelectorAll('[role="menuitem"]');
    expect(items.length).toBeGreaterThan(1);
    expect(document.activeElement).toBe(items[0]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    press("Escape");
    expect(dialog.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(add);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("supports search, expand, restore, Escape and return focus", () => {
    const { launcher, dialog, dispatch } = mount();
    expect(document.activeElement).toBe(dialog);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const resize = dialog.querySelector<HTMLButtonElement>('button[aria-label="Maximize"]')!;
    flushSync(() => resize.click());
    expect(dialog.dataset.expanded).toBe("true");
    flushSync(() => resize.click());
    expect(dialog.dataset.expanded).toBe("false");
    press("f", { ctrlKey: true });
    expect(document.activeElement).toBe(dialog.querySelector("header input"));
    press("Escape");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "closeSkills" });
    root!.unmount();
    root = undefined;
    expect(document.activeElement).toBe(launcher);
  });

  it("keeps shortcuts inside the window and protects an unsaved editor on dismissal", async () => {
    const { dialog, dispatch, backRef } = mount();
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    try {
      press("k", { metaKey: true });
      expect(outside).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", outside);
    }
    const button = (selector: string) => dialog.querySelector<HTMLElement>(selector)!;
    await vi.waitFor(() => expect(button("[data-finder-row]")).toBeTruthy());
    flushSync(() => button("[data-finder-row]").click());
    await vi.waitFor(() => expect(dialog.textContent).toContain("Original"));
    flushSync(() => button("[data-finder-edit]").click());
    const editor = dialog.querySelector("textarea")!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "Unsaved");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    dialog.focus();
    press("Escape");
    expect(document.activeElement).toBe(editor);
    flushSync(() => backRef.current!(true));
    expect(dispatch, "a chat link waits for unsaved text as well").not.toHaveBeenCalled();
    flushSync(() => button('[data-finder-inspector] [aria-label="Close"]').click());
    expect(dialog.querySelector("textarea")?.value).toBe("Unsaved");
    const cancel = button("[data-finder-save]").previousElementSibling as HTMLButtonElement;
    cancel.focus();
    flushSync(() => cancel.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(dialog));
    press("Escape");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "closeSkills" });
  });

  it("handles phone Back before the page underneath", () => {
    const { backRef, dispatch } = mount();
    press("n", { ctrlKey: true });
    flushSync(() => backRef.current!());
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(dispatch).not.toHaveBeenCalled();
    flushSync(() => backRef.current!());
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "closeSkills" });
  });

  it("closes at once for a chat link, with the prompt that is open in it", () => {
    const { backRef, dispatch } = mount();
    press("n", { ctrlKey: true });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    flushSync(() => backRef.current!(true));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "closeSkills" });
  });

  describe("with work under way", () => {
    /** The server's answer to the work, while it waits for one. */
    let end: ((answer: object, status?: number) => void) | undefined;
    const begin = async () => {
      const page = mount();
      await vi.waitFor(() => expect(page.dialog.querySelector("[data-finder-row]")).toBeTruthy());
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => {
        end = (answer, status = 200) => { end = undefined; resolve(Response.json(answer, { status })); };
      })));
      flushSync(() => page.dialog.querySelector<HTMLElement>("[data-finder-row]")!.click());
      return page;
    };
    const duplicate = () => press("d", { metaKey: true });
    const newSkill = () => {
      press("n", { metaKey: true });
      const name = document.querySelector<HTMLInputElement>('[aria-labelledby="finder-quick-prompt-title"] input')!;
      flushSync(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "demo");
        name.dispatchEvent(new Event("input", { bubbles: true }));
      });
      flushSync(() => name.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    };
    const askForChat = async ({ backRef, dispatch }: ReturnType<typeof mount>, ask = () => backRef.current!(true)) => {
      await vi.waitFor(() => expect(end).toBeTruthy());
      flushSync(ask);
      press("Escape");
      expect(dispatch).not.toHaveBeenCalled();
    };
    const goes = { type: "closeSkills" }, copied = { skill: { id: "ws:demo-2", name: "demo-2" } };

    it.each([["a chat link", true], ["a chat opened behind it", false]])("lets it end, then makes way for %s", async (_, link) => {
      const page = await begin();
      duplicate();
      await askForChat(page, link ? undefined : () => page.now({ skillsFinder: { left: 1 } }));
      end!(copied);
      await vi.waitFor(() => expect(page.dispatch).toHaveBeenCalledExactlyOnceWith(goes));
    });

    it.each([["below the skills", duplicate], ["in a prompt", newSkill]])("stays when it failed, so the error %s is read", async (_, work) => {
      const page = await begin();
      work();
      await askForChat(page);
      end!({ error: "No room left" }, 500);
      await vi.waitFor(() => expect(document.body.textContent).toContain("No room left"));
      expect(page.dispatch).not.toHaveBeenCalled();
    });

    it("makes way although a prompt had failed earlier and is closed again", async () => {
      const page = await begin();
      newSkill();
      await vi.waitFor(() => expect(end).toBeTruthy());
      end!({ error: "No room left" }, 500);
      await vi.waitFor(() => expect(document.body.textContent).toContain("No room left"));
      press("Escape");
      expect(document.body.textContent).not.toContain("No room left");
      duplicate();
      await askForChat(page);
      end!(copied);
      await vi.waitFor(() => expect(page.dispatch).toHaveBeenCalledExactlyOnceWith(goes));
    });

    it("lets the person answer what it asks first", async () => {
      vi.spyOn(navigator.clipboard, "readText").mockResolvedValue("https://github.com/acme/skills");
      const page = await begin();
      press("v", { metaKey: true });
      await askForChat(page);
      end!({ conflicts: [{ name: "demo", identical: false, existingScope: { allBots: true, departments: [], bots: [] } }] }, 409);
      await vi.waitFor(() => expect(document.querySelector('[aria-labelledby="skill-collision-title"]')).toBeTruthy());
      expect(page.dispatch).not.toHaveBeenCalled();
      press("Escape");
      expect(page.dispatch).toHaveBeenCalledExactlyOnceWith(goes);
    });
  });

  // A colleague's chat is open behind the window.
  const behind = store.reducer({
    ...store.initialState, hydrated: true, config: { team: { name: "Acme" } }, activeView: "direct", directPeer: "ann@acme.test", selectedId: "a",
    bots: ["a", "b"].map((id) => ({ id, threadId: `${id}-chat`, name: id, messages: [] })),
  } as unknown as store.AppState, { type: "showSkills" });
  const made = { id: "c", threadId: "c-chat", name: "c", messages: [] } as unknown as store.Bot;
  const over = (action: store.Action) => {
    const { dispatch, now } = mount();
    now(behind);
    const after = store.reducer(behind, action);
    now(after);
    now({ ...after, connected: true });
    return dispatch;
  };

  it.each<store.Action>([
    { type: "showDirect", peer: "ann@acme.test" }, { type: "showDirect", peer: "bob@acme.test" }, { type: "select", id: "a" }, { type: "select", id: "b" },
    { type: "switchTask", botId: "a", threadId: "older" }, { type: "newTask", botId: "a" }, { type: "showRoutines" }, { type: "showTeam" }, { type: "botAdded", bot: made },
  ])("makes way for a chat or page opened behind it, the one already there as well: %o", (action) => {
    expect(over(action)).toHaveBeenCalledExactlyOnceWith({ type: "closeSkills" });
  });

  it.each<store.Action>([
    { type: "hydrate", bots: [made], groups: [], sections: [] } as unknown as store.Action, { type: "deleteBot", botId: "a" }, { type: "showChat" }, { type: "botAdded", bot: made, preserveSelection: true },
  ])("stays when what is behind it only changed, a chat deleted elsewhere for one: %o", (action) => {
    expect(over(action)).not.toHaveBeenCalled();
  });

  it("is on the level of Settings, so Settings opened from the app's menu is in front of it", () => {
    const { dialog } = mount();
    const settings = /\.glass-popup-frame \{[^}]*z-index: (\d+)/.exec(readFileSync("src/styles.css", "utf8"))![1];
    expect(dialog.parentElement!.className.split(" ")).toContain(`z-${settings}`);
  });

  it.each([[undefined, "0px"], ["darwin", "40px"], ["win32", "40px"], ["linux", "0px"]])("filling the window it stays clear of what is along the edges of the app's window (%s)", (platform, bar) => {
    if (platform) vi.stubGlobal("ogb", { platform });
    const { dialog } = mount();
    const frame = dialog.parentElement!, classes = (element: HTMLElement) => element.className.split(" ");
    expect(frame.style.getPropertyValue("--window-bar"), "the Mac's window buttons and the places' tabs").toBe(bar);
    flushSync(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Maximize"]')!.click());
    expect(frame.dataset.filled).toBe("true");
    for (const filled of ["max-md:", "data-[filled=true]:"]) expect(classes(frame)).toEqual(expect.arrayContaining([`${filled}pt-(--window-bar)`, `${filled}pl-[var(--rail-beside,0px)]`]));
    for (const filled of ["max-md:", "data-[expanded=true]:"]) {
      expect(classes(dialog), "a phone's status bar and home indicator").toEqual(expect.arrayContaining([`${filled}pt-[env(safe-area-inset-top)]`, `${filled}pb-[env(safe-area-inset-bottom)]`]));
    }
  });

  it("closes a nested prompt first and only dismisses on the backdrop", () => {
    const { dialog, dispatch } = mount();
    press("n", { metaKey: true });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    press("Escape");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(dispatch).not.toHaveBeenCalled();
    dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "closeSkills" });
  });
});
