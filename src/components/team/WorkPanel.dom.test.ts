// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BoardItem } from "../../../shared/board";
import type { AppState } from "@/state/store";

const sent = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: Record<string, unknown> | undefined }>, item: null as unknown, group: null as unknown, board: null as { items: unknown[]; you: string } | null }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: vi.fn(async (path: string, init?: RequestInit) => {
  sent.calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (path === "/api/workflows/decisions") return {decisions:[]};
  if (path === "/api/board") { if (sent.board) return sent.board; throw new Error("offline"); }
  return path.startsWith("/api/board/people") ? { people: [{ email: "bob@acme.test", name: "Bob" }] } : { item: sent.item, group: sent.group };
}) }));

const { initialState, StoreContext } = await import("@/state/store");
const { closeInbox, currentInboxPanel, openInboxWork, setInboxView } = await import("@/state/inbox");
const { setTeamPeople } = await import("@/state/team-people");
const { readTeamWorkAgain } = await import("./work-store");
const { publishMissedFrames } = await import("@/lib/live-events");
const { WorkKeeper } = await import("@/testing/work-keeper");
const { PHONE_LAYOUT, TOUCH_SCREEN } = await import("@/lib/use-media-query");
const { WorkPanel } = await import("./WorkPanel");
const { WorkText } = await import("../WorkText");

const base: BoardItem = { threadId: "a", groupId: "g", title: "Send the pricing", state: "ready", needs: [], labels: {}, attempts: 0, createdAt: 1, updatedAt: 7,
  createdBy: { kind: "person", id: "olive", name: "Olive" }, forPerson: { key: "me", name: "Ada" }, handoff: { target: { kind: "person", key: "me", name: "Ada" }, review: true, phase: "assigned", deliveries: [] } };
const inReview: BoardItem = { ...base, threadId: "r", title: "Pricing copy", createdBy: { kind: "person", id: "me", name: "Ada" },
  handoff: { target: { kind: "person", key: "bob", name: "Bob" }, review: true, phase: "review", deliveries: [{ by: "Bob", at: 5, text: "Here it is", file: { path: "copy.md", size: 3, modifiedAt: 4 } }] } };
const dispatch = vi.fn();
let root: Root, state: AppState;
const draw = (over: Partial<AppState> = {}, overlay = false) => act(async () => {
  state = { ...initialState, bots: [{ id: "scout", name: "Scout", color: "blue", threadId: "s", tasks: [], messages: [] }], groups: [{ id: "g", name: "Launch week", threadId: "gt", memberIds: ["scout"], tasks: [], messages: [] }],
    config: { team: { id: "acme", name: "Acme", role: "member" }, features: { teamLayout: true } }, ...over } as unknown as AppState;
  root.render(createElement(StoreContext.Provider, { value: { state, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(WorkKeeper), currentInboxPanel().open ? createElement(WorkPanel, { overlay }) : null));
});
const show = (items: BoardItem[], you = "me") => act(async () => { sent.board = { items, you }; readTeamWorkAgain(); });
const open = (view: Parameters<typeof openInboxWork>[0] = {}) => act(async () => openInboxWork(view));
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const words = () => [...document.querySelectorAll("[data-work-panel] button")].map((button) => button.textContent).filter(Boolean);
const press = (text: string) => act(async () => { [...document.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent === text)!.click(); });
const type = (selector: string, value: string) => act(async () => {
  const field = q(selector) as HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sent.calls = []; sent.item = null; sent.board = { items: [], you: "me" }; dispatch.mockReset();
  setInboxView({ botId: null, threadId: null, rows: [], anchor: null });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open();
  await draw();
});
afterEach(async () => {
  await act(async () => { root.unmount(); setTeamPeople(null); setInboxView(null); closeInbox(); });
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the Work column", () => {
  it("is one list: what waits on the person, the rest, and what is finished behind a fold", async () => {
    await show([base, { ...base, threadId: "b", title: "Someone else's", forPerson: { key: "bob", name: "Bob" } }, { ...base, threadId: "c", title: "Old one", state: "done" }]);
    const rows = () => [...document.querySelectorAll<HTMLElement>("[data-work-row]")].map((row) => row.dataset.workRow);
    expect(rows()).toEqual(["a", "b"]);
    expect(q('input[type="search"]')).toBeNull();
    expect(document.body.textContent).not.toMatch(/catch-up|Decision/);
    await press("Finished (1)");
    expect(rows()).toEqual(["a", "b", "c"]);
  });

  it("says over open work that the team's limit holds it", async () => {
    const config = { team: { id: "acme", name: "Acme" }, features: { teamLayout: true }, teamLimit: { resetsAt: Date.UTC(2099, 0, 1) } } as unknown as AppState["config"];
    await show([{ ...base, state: "done" }]);
    await draw({ config });
    expect(q("[data-team-limit-line]")).toBeNull();
    await show([base, { ...base, threadId: "b", title: "Check the logs", forPerson: undefined, handoff: undefined, forBotId: "scout" }]);
    const line = "The team's limit is reached. Bots start again on Jan 1. An admin can raise it.";
    expect(q("[data-team-limit-line]")!.textContent).toBe(line);
    await open({ threadId: "b" });
    expect(q("[data-team-limit-line]")!.textContent, "a bot has it next").toBe(line);
    await open({ threadId: "a" });
    expect(q("[data-team-limit-line]"), "a person does it").toBeNull();
    await open();
    const me = { email: "me", name: "Ada", role: "admin", you: true as const };
    await act(async () => setTeamPeople({ people: [me], me, admin: true, needsYou: [] }));
    await press("Raise it");
    expect(dispatch).toHaveBeenCalledWith({ type: "showTeam" });
    expect(currentInboxPanel().open).toBe(false);
  });

  it("leaves the limit to a bot's chat beside it, which says it where the composer was", async () => {
    const config = { team: { id: "acme", name: "Acme" }, features: { teamLayout: true }, teamLimit: { resetsAt: Date.UTC(2099, 0, 1) } } as unknown as AppState["config"];
    const says = async (over: Partial<AppState>, overlay = false) => { await draw({ config, ...over }, overlay); return q("[data-team-limit-line]") !== null; };
    await show([{ ...base, forPerson: undefined, handoff: undefined, forBotId: "scout" }]);
    for (const view of [{}, { threadId: "a" }]) {
      await open(view);
      expect(await says({ selectedId: "scout" })).toBe(false);
      for (const over of [{ selectedId: "g" }, { selectedId: "scout", activeView: "team" }, { selectedId: "scout", pluginsOpen: true }, { selectedId: "scout", config: { ...config, heldBots: ["scout"] } },
        { selectedId: "scout", bots: [{ ...state.bots[0]!, yourAccess: "view" }] }] as Partial<AppState>[])
        expect(await says(over), JSON.stringify(over)).toBe(true);
      expect(await says({ selectedId: "scout" }, true), "over the chat").toBe(true);
    }
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_LAYOUT, addEventListener() {}, removeEventListener() {} }));
    expect(await says({ selectedId: "scout" }), "a phone").toBe(true);
  });

  it("opens a piece in place, goes back to its row, and closes from the list", async () => {
    await show([base]);
    await act(async () => q('[data-work-row="a"]')!.click());
    expect(q("[data-work-item]")!.textContent).toContain("Send the pricing");
    const escape = () => act(async () => { q("[data-work-panel]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await escape();
    expect(document.activeElement).toBe(q('[data-work-row="a"]'));
    await escape();
    expect(currentInboxPanel().open).toBe(false);
  });

  it("starts with one line and one way to make work, and has another in its header once there is some", async () => {
    await show([]);
    expect(q("[data-work-panel]")!.textContent).toBe("WorkNo work here yetNew work");
    expect(q("[data-work-new]")).toBeNull();
    await show([base]);
    expect(q("[data-work-new]")).not.toBeNull();
  });

  it("shows whoever opens a piece the rest of what was asked", async () => {
    await show([{ ...base, details: "Friday 10:00\nhttps://acme.test/brief" }]);
    expect(q('[data-work-row="a"]')!.textContent).not.toContain("Friday");
    await open({ threadId: "a" });
    expect(q("[data-work-item]")!.textContent).toContain("Friday 10:00\nhttps://acme.test/brief");
  });

  it("gives the one it is for the hand-in, and nobody else a button they can't use", async () => {
    await show([base]);
    await open({ threadId: "a" });
    expect(words()).toEqual(expect.arrayContaining(["Accept"]));
    expect(words()).not.toContain("More");
    expect(q("[data-work-item] textarea"), "nothing to hand in before they said yes").toBeNull();
    sent.item = { ...base, handoff: { ...base.handoff!, phase: "accepted" } };
    await press("Accept");
    expect(sent.calls.at(-1)).toEqual({ path: "/api/board/items/a", body: { action: "accept", expectedAt: 7 } });
    expect(words()).not.toContain("Accept");
    await type("[data-work-item] textarea", "Done, see the sheet");
    sent.item = { ...base, updatedAt: 8, state: "done" };
    await press("Hand in");
    expect(sent.calls.at(-1)).toEqual({ path: "/api/board/items/a", body: { action: "submit", expectedAt: 7, result: "Done, see the sheet" } });
    expect(words()).toEqual(["Open conversationLaunch week"]);
    await show([base], "bob");
    expect(words()).toEqual(["Open conversationLaunch week"]);
  });

  it("lets the one who asked approve or ask for changes, and keeps the rare things behind More", async () => {
    await show([inReview]);
    await open({ threadId: "r" });
    expect(q("[data-work-item] a[download]")!.textContent).toContain("copy.md");
    expect(words()).toEqual(expect.arrayContaining(["Ask for changes", "Approve", "More"]));
    expect(words()).not.toContain("Cancel work");
    await press("Ask for changes");
    await type("[data-work-item] textarea", "Shorter please");
    sent.item = { ...inReview, updatedAt: 9 };
    await press("Send back");
    expect(sent.calls.at(-1)!.body).toEqual({ action: "return", expectedAt: 7, result: "Shorter please" });
    await press("More");
    await press("Cancel work");
    expect(sent.calls.filter((call) => call.body?.action === "cancel")).toEqual([]);
    await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].find((button) => button.textContent === "Cancel work")!.click(); });
    expect(sent.calls.at(-1)!.body).toMatchObject({ action: "cancel" });
  });

  it("keeps the work and a half-written form when a later read of it fails", async () => {
    vi.useFakeTimers();
    try {
      await show([base]);
      await open({ text: "" });
      await type("[data-work-form] textarea", "Write the long launch brief");
      const typed = () => (q("[data-work-form] textarea") as HTMLTextAreaElement | null)?.value;
      sent.board = null;
      await act(async () => publishMissedFrames());
      expect(typed()).toBe("Write the long launch brief");
      expect(q('[role="alert"]')).toBeNull();
      sent.board = { items: [base, { ...base, threadId: "new", title: "Came in meanwhile" }], you: "me" };
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(typed()).toBe("Write the long launch brief");
      await open();
      expect(document.body.textContent, "read again by itself").toContain("Came in meanwhile");
    } finally { vi.useRealTimers(); }
  });

  it("says when the work could not be read at all, and reads it again", async () => {
    sent.board = null;
    await act(async () => readTeamWorkAgain());
    expect(q('[role="alert"]')).not.toBeNull();
    sent.board = { items: [base], you: "me" };
    await press("Try again");
    expect(q('[data-work-row="a"]')).not.toBeNull();
  });

  it("keeps reading by itself after a first read that failed, and says so only until one goes through", async () => {
    vi.useFakeTimers();
    try {
      sent.board = null;
      await act(async () => readTeamWorkAgain());
      const later = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      await later();
      expect(q('[role="alert"]'), "a second one failed too").not.toBeNull();
      sent.board = { items: [base], you: "me" };
      await later();
      expect(q('[role="alert"]')).toBeNull();
      expect(q('[data-work-row="a"]')).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("gives the focus back to where it was opened from", async () => {
    await act(async () => closeInbox());
    await draw();
    const from = document.body.appendChild(document.createElement("button"));
    from.focus();
    await open();
    await draw();
    expect(document.activeElement).toBe(q("[data-work-panel]"));
    await act(async () => { q("[data-work-panel]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await draw();
    expect(q("[data-work-panel]")).toBeNull();
    expect(document.activeElement).toBe(from);
  });

  it("puts the cursor in the hand-in as the work is accepted, on a touch screen the focus in the item", async () => {
    const accepted: BoardItem = { ...base, handoff: { ...base.handoff!, phase: "accepted" } };
    const accept = async () => {
      await show([]);
      await show([base]);
      await open({ threadId: "a" });
      sent.item = accepted;
      const button = [...document.querySelectorAll<HTMLElement>("[data-work-item] button")].find((one) => one.textContent === "Accept")!;
      button.focus();
      await press("Accept");
      await act(async () => { await new Promise((done) => requestAnimationFrame(done)); });
      expect(button.isConnected).toBe(false);
    };
    await accept();
    expect(document.activeElement).toBe(q("[data-work-item] textarea"));
    await open();
    await open({ threadId: "a" });
    expect(document.activeElement, "accepted on its card, which opens it here").toBe(q("[data-work-item] textarea"));
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === TOUCH_SCREEN, addEventListener() {}, removeEventListener() {} }));
    await accept();
    expect(document.activeElement).toBe(q("[data-work-item]"));
  });

  it("leaves the cursor where someone types when work comes back to them", async () => {
    const mine = inReview.handoff!, back: BoardItem = { ...base, threadId: "r", updatedAt: 9, handoff: { ...mine, target: base.handoff!.target, phase: "returned" } };
    await show([{ ...back, updatedAt: 8, forPerson: inReview.forPerson, handoff: { ...back.handoff!, phase: "review" } }]);
    await open({ threadId: "r" });
    const composer = document.body.appendChild(document.createElement("textarea"));
    composer.focus();
    await show([back]);
    expect(q("[data-work-item] textarea")).not.toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("leaves Escape to a dialog or a menu of its own", async () => {
    await show([inReview]);
    await open({ threadId: "r" });
    await press("More");
    await press("Cancel work");
    const escape = (from: Element) => act(async () => { from.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await escape(document.querySelector('[role="alertdialog"] button')!);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(q("[data-work-item]")!.dataset.workItem).toBe("r");
    await open({ text: "Typed" });
    await act(async () => q("[data-work-form] [data-select-trigger]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    await escape(q("[data-select-menu]")!);
    expect((q("[data-work-form] textarea") as HTMLTextAreaElement).value).toBe("Typed");
  });

  it("offers an admin what a member can't do, and nobody anything in a group they may only read", async () => {
    await show([{ ...base, forPerson: { key: "bob", name: "Bob" } }]);
    await open({ threadId: "a" });
    expect(words()).toEqual(["Open conversationLaunch week"]);
    await act(async () => setTeamPeople({ people: [], me: null, admin: true, needsYou: [] } as never));
    expect(words()).toEqual(["Open conversationLaunch week", "More"]);
    await draw({ bots: [{ ...state.bots[0]!, yourAccess: "view" }] } as Partial<AppState>);
    expect(words()).toEqual(["Open conversationLaunch week"]);
  });

  it("makes new work from a message, says who sees it, and shows what it made", async () => {
    await show([]);
    await open({ text: "Write the launch post\nTwo paragraphs", groupId: "g" });
    expect(document.body.textContent).toContain("Everyone in Launch week will see this.");
    expect((q("[data-work-form] button[type=submit]") as HTMLButtonElement).disabled).toBe(true);
    await type("[data-work-form] select", "p:bob@acme.test");
    await act(async () => q("[data-work-form] [role=switch]")!.click());
    sent.item = { ...base, threadId: "made", title: "Write the launch post" };
    await act(async () => (q("[data-work-form]") as HTMLFormElement).requestSubmit());
    expect(sent.calls.at(-1)).toEqual({ path: "/api/board/items", body: { groupId: "g", title: "Write the launch post", text: "Write the launch post\nTwo paragraphs", forEmail: "bob@acme.test", review: true } });
    expect(q("[data-work-item]")!.dataset.workItem).toBe("made");
  });

  it("offers Everyone before anyone opened it, and makes that chat only when the work is made", async () => {
    await show([]);
    setTeamPeople({ people: [{ email: "bob@acme.test", name: "Bob", role: "member" }], me: null, admin: false, needsYou: [] } as never);
    await open({ text: "Pick a date" });
    expect(document.body.textContent).toContain("Everyone in Acme will see this.");
    await type("[data-work-form] select", "p:bob@acme.test");
    expect(sent.calls.filter((call) => call.path !== "/api/board" && call.path !== "/api/workflows/decisions")).toEqual([]);
    sent.item = { ...base, threadId: "made" };
    sent.group = { id: "all", name: "Everyone", defaultKind: "team" };
    await act(async () => (q("[data-work-form]") as HTMLFormElement).requestSubmit());
    expect(sent.calls.at(-1)).toMatchObject({ path: "/api/board/items", body: { groupId: "all", title: "Pick a date" } });
  });

  it("takes the place of a bot's settings or a thread, and gives it back to them", async () => {
    await act(async () => root.render(null));
    await draw({ settingsOpen: true });
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: false });
    expect(dispatch).toHaveBeenCalledWith({ type: "closeForkPanel" });
    await draw({ settingsOpen: false });
    expect(currentInboxPanel().open).toBe(true);
    await draw({ settingsOpen: true });
    expect(currentInboxPanel().open).toBe(false);
  });

  it("shows links someone handed in as something to press", async () => {
    await act(async () => root.render(createElement(WorkText, { text: "See https://acme.test/a now" })));
    expect(q("button")!.textContent).toBe("https://acme.test/a");
  });
});
