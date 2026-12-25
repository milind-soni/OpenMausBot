// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ items: [] as BoardItem[], calls: [] as Array<{ path: string; method: string; body?: unknown }>, view: null as null | { rows: Array<{ id: string; tab: string; kind?: string; unread?: boolean }> } }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("../../state/api", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ path, method: init?.method ?? "GET", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/api/board") return { items: server.items, you: "me" };
    if (path.startsWith("/api/board/items/")) return { item: server.items[0] };
    const done = /^\/api\/inbox\/([\w-]+)\/done$/.exec(path);
    if (done && server.view) server.view = { ...server.view, rows: server.view.rows.map((row) => (row.id === done[1] ? { ...row, tab: "done", unread: false } : row)) };
    if (path === "/api/inbox/read-all" && server.view) server.view = { ...server.view, rows: server.view.rows.map((row) => (row.unread && row.kind === "result"
      ? { ...row, unread: false, tab: "done" }
      : { ...row, unread: false })) };
    return server.view;
  }),
}));

import { setAdvancedMode } from "@/lib/interface-mode";
import { initialState, StoreContext, type AppState, type Bot } from "@/state/store";
import { BOT_BUTTON, botButtonTone } from "@/lib/bot-button";
import { setTeamPeople } from "@/state/team-people";
import { openInboxWork, closeInbox, currentInbox, currentInboxPanel, inboxVersion, openInbox, setInboxView, useInboxLoader } from "@/state/inbox";
import { approvalRow, INBOX_NOW, inboxView, messageRow, questionRow, reportRow, settledRow } from "@/testing/inbox-fixture";
import { menuOptions, openSelect, pickOption, selectTrigger } from "@/testing/select";
import type { BoardItem } from "../../../shared/board";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import { InboxCardSlot } from "./InboxCard";
import { INBOX_WAITING_ONLY_KEY } from "@/lib/inbox-waiting-only";
import { InboxPanel } from "./InboxPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const dispatch = vi.fn();
const mount = (child: ReactElement, bots: Bot[] = [], extra: Partial<AppState> = {}) => act(async () => {
  root.render(createElement(StoreContext.Provider,
    { value: { state: { ...initialState, bots, ...extra } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, child));
});
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const click = (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click(); });
const type = (element: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const shown = (view: InboxView) => { server.view = view; setInboxView(view); };

beforeEach(() => {
  localStorage.removeItem(INBOX_WAITING_ONLY_KEY);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  server.calls.length = 0;
  server.items = [];
  dispatch.mockClear();
  shown(inboxView());
});
afterEach(() => {
  act(() => root.unmount());
  setTeamPeople(null);
  closeInbox();
  setTeamPeople(null);
  setInboxView(null);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setAdvancedMode(false);
});

const mountTeamInbox = () => mount(createElement(InboxPanel), [], {
  config: { team: { id: "acme", name: "Acme" } } as AppState["config"],
  groups: [{ id: "g", name: "Launch", threadId: "root", messages: [], memberIds: [], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: INBOX_NOW }],
});

describe("the inbox waiting filter", () => {
  const listed = () => [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")].map((row) => row.dataset.inboxRow);

  it("is off by default, then keeps only needs-you rows and remembers the choice", async () => {
    openInbox();
    await mount(createElement(InboxPanel));
    const toggle = () => document.querySelector<HTMLElement>("[data-inbox-waiting-only]")!;
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(toggle().textContent).toBe("Waiting for me");
    expect(listed()).toEqual([approvalRow.id, questionRow.id, messageRow.id, reportRow.id]);

    await click("[data-inbox-waiting-only]");
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(listed()).toEqual([approvalRow.id, questionRow.id]);
    expect(localStorage.getItem(INBOX_WAITING_ONLY_KEY)).toBe("1");

    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    openInbox();
    await mount(createElement(InboxPanel));
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(listed()).toEqual([approvalRow.id, questionRow.id]);
  });

  it("says when nothing is waiting and offers the full inbox", async () => {
    shown(inboxView([messageRow, reportRow]));
    localStorage.setItem(INBOX_WAITING_ONLY_KEY, "1");
    openInbox();
    await mount(createElement(InboxPanel));
    expect(document.querySelector("[data-inbox-empty]")).toBeNull();
    expect(document.querySelector("[data-inbox-waiting-empty]")!.textContent).toContain("Nothing is waiting on you.");
    await click("[data-inbox-waiting-empty] button");
    expect(document.querySelector("[data-inbox-waiting-only]")!.getAttribute("aria-pressed")).toBe("false");
    expect(listed()).toEqual([messageRow.id, reportRow.id]);
    expect(localStorage.getItem(INBOX_WAITING_ONLY_KEY)).toBe("0");
  });

  it("does not claim nothing is waiting when a teammate fix is", async () => {
    shown(inboxView([messageRow, reportRow]));
    localStorage.setItem(INBOX_WAITING_ONLY_KEY, "1");
    openInbox();
    await mount(createElement(InboxPanel));
    await act(async () => { setTeamPeople({ people: [], me: null, admin: true, needsYou: [
      { kind: "connection", id: "c", at: 1, app: "github", botIds: ["reporter"], threadId: "rep-main", text: "Reconnect GitHub" },
    ] }); });
    expect(document.querySelector("[data-inbox-waiting-empty]")).toBeNull();
    expect(document.querySelector("[data-inbox-empty]")).toBeNull();
    expect(document.querySelector("[data-inbox-fixes]")).not.toBeNull();
  });

  it("keeps a search and its no-match line reachable while a fix shows", async () => {
    setAdvancedMode(true);
    shown(inboxView([messageRow, reportRow]));
    openInbox();
    await mount(createElement(InboxPanel));
    await act(async () => { setTeamPeople({ people: [], me: null, admin: true, needsYou: [
      { kind: "connection", id: "c", at: 1, app: "github", botIds: ["reporter"], threadId: "rep-main", text: "Reconnect GitHub" },
    ] }); });
    await type(document.querySelector<HTMLInputElement>('input[type="search"]')!, "Daily");
    await click("[data-inbox-waiting-only]");
    expect(document.querySelector("[data-inbox-waiting-empty]")).toBeNull();
    expect(document.querySelector('input[type="search"]')).not.toBeNull();
    expect(document.querySelector("[data-inbox-list]")!.textContent).toContain("Nothing in the inbox matches.");
  });

  it("offers Mark all as read only after the full inbox is visible", async () => {
    openInbox();
    await mount(createElement(InboxPanel));
    await click("[data-inbox-waiting-only]");
    expect(document.querySelector("[data-inbox-mark-all]")).toBeNull();
    expect(server.calls).not.toContainEqual({ path: "/api/inbox/read-all", method: "POST" });
    await click("[data-inbox-waiting-only]");
    await click("[data-inbox-mark-all]");
    expect(server.calls).toContainEqual({ path: "/api/inbox/read-all", method: "POST" });
  });

  it("leaves the active and finished conversation lists out while it is on", async () => {
    setAdvancedMode(true);
    const ada = { id: "ada", name: "Ada", threadId: "ada-main", tasks: [
      { threadId: "ada-run", title: "Ada running", createdAt: 0, updatedAt: INBOX_NOW - 60_000, busy: true },
      { threadId: "ada-done", title: "Ada finished", createdAt: 0, updatedAt: INBOX_NOW - 500 * 60_000 },
    ] } as unknown as Bot;
    openInbox();
    await mount(createElement(InboxPanel), [ada]);
    expect(document.querySelector("[data-inbox-active]")).not.toBeNull();
    expect(document.querySelector("[data-inbox-finished]")).not.toBeNull();
    expect(document.querySelector("[data-inbox-thread-filter]")).not.toBeNull();
    await click("[data-inbox-waiting-only]");
    expect(document.querySelector("[data-inbox-active]")).toBeNull();
    expect(document.querySelector("[data-inbox-finished]")).toBeNull();
    expect(document.querySelector("[data-inbox-thread-filter]")).toBeNull();
  });

  it("keeps what a teammate must fix visible while the conversation lists are hidden", async () => {
    openInbox();
    await mount(createElement(InboxPanel));
    await act(async () => { setTeamPeople({ people: [], me: null, admin: true, needsYou: [
      { kind: "connection", id: "c", at: 1, app: "github", botIds: ["reporter"], threadId: "rep-main", text: "Reconnect GitHub" },
    ] }); });
    expect(document.querySelector("[data-inbox-fixes]")).not.toBeNull();
    await click("[data-inbox-waiting-only]");
    expect(document.querySelector("[data-inbox-fixes]")).not.toBeNull();
    expect(document.querySelector("[data-inbox-active]")).toBeNull();
  });

  it("hides active conversations and Show earlier in Simple mode while it is on", async () => {
    const ada = { id: "ada", name: "Ada", threadId: "ada-main", tasks: [
      { threadId: "ada-run", title: "Ada running", createdAt: 0, updatedAt: INBOX_NOW - 60_000, busy: true },
      { threadId: "ada-done", title: "Ada finished", createdAt: 0, updatedAt: INBOX_NOW - 500 * 60_000 },
    ] } as unknown as Bot;
    openInbox();
    await mount(createElement(InboxPanel), [ada]);
    expect(document.querySelector("[data-inbox-active]")).not.toBeNull();
    expect(document.querySelector("[data-inbox-earlier-toggle]")).not.toBeNull();
    await click("[data-inbox-waiting-only]");
    expect(document.querySelector("[data-inbox-active]")).toBeNull();
    expect(document.querySelector("[data-inbox-earlier-toggle]")).toBeNull();
  });

  it("says no inbox line matches the search instead of claiming nothing waits", async () => {
    setAdvancedMode(true);
    openInbox();
    await mount(createElement(InboxPanel));
    await click("[data-inbox-waiting-only]");
    await type(document.querySelector<HTMLInputElement>('input[type="search"]')!, "daily");
    expect(document.querySelector("[data-inbox-waiting-empty]")).toBeNull();
    expect(document.querySelector("[data-inbox-list]")!.textContent).toContain("Nothing in the inbox matches.");
  });
});

describe("the inbox panel", () => {
  it("identifies the sender, keeps feedback optional and approves the displayed version", async () => {
    setTeamPeople({ people: [], me: null, admin: false, needsYou: [] });
    const reviewer = { key: "me", name: "Ada" };
    server.items = [{
      threadId: "review", groupId: "g", title: "Release notes", state: "ready", needs: [], labels: {}, attempts: 0,
      createdBy: { kind: "person", id: "me", name: "Ada" }, forPerson: reviewer, createdAt: INBOX_NOW, updatedAt: INBOX_NOW,
      handoff: { phase: "review", review: true, target: { kind: "person", name: "Ben", key: "ben" },
        deliveries: [{ by: "Ben", text: "Friday at noon.", at: INBOX_NOW }] },
    }];
    openInboxWork({ threadId: "review" });
    await mountTeamInbox();
    const team = document.querySelector("[data-inbox-team]")!;
    const button = (text: string) => [...team.querySelectorAll("button")].find(element => element.textContent === text)!;
    expect(team.textContent).toContain("Ben asked for your approval");
    expect(team.querySelector("textarea")).toBeNull();
    expect(button("Cancel work").closest("details")?.open).toBe(false);
    await act(async () => button("Request changes").click());
    expect(team.querySelector("textarea")?.getAttribute("aria-label")).toBe("What should change?");
    expect(button("Send feedback").disabled).toBe(true);
    await act(async () => button("Cancel").click());
    expect(server.calls.some(call => call.method === "PATCH")).toBe(false);
    await act(async () => button("Approve").click());
    expect(server.calls.filter(call => call.method === "PATCH")).toEqual([
      { method: "PATCH", path: "/api/board/items/review", body: { action: "approve", expectedAt: INBOX_NOW } },
    ]);
  });

  it("keeps All first, shares one work list, and opens private excerpts inside Inbox without posting", async () => {
    setTeamPeople({ people: [], me: null, admin: false, needsYou: [] });
    openInbox();
    await mountTeamInbox();
    expect(document.querySelector('[data-inbox-view-tab="all"]')?.getAttribute("aria-selected")).toBe("true");
    await click('[data-inbox-view-tab="team"]');
    expect(document.querySelector("[data-inbox-panel] [data-inbox-team]")).toBeTruthy();
    expect(document.querySelector('[data-inbox-team] [role="dialog"]')).toBeNull();
    expect(server.calls.filter(call => call.path === "/api/board")).toHaveLength(1);
    await act(async () => openInboxWork({ text: "Selected text" }));
    expect(document.querySelector<HTMLTextAreaElement>("[data-inbox-team] textarea")?.value).toBe("Selected text");
    expect(document.querySelector<HTMLSelectElement>("[data-inbox-team] select")?.value).toBe("");
    expect(document.querySelector("[data-inbox-team] details[open]")).toBeNull();
    expect(server.calls.some(call => call.method === "POST")).toBe(false);
    await click('[data-inbox-team] [aria-label="Back"]');
    expect(currentInboxPanel().teamWork?.text).toBeUndefined();
    await click('[data-inbox-view-tab="my-work"]');
    expect(currentInboxPanel().teamWork).toBeUndefined();
    expect(document.querySelector("[data-inbox-my-work]")).toBeTruthy();
  });

  it("is one list, newest first, with a dot on what waits on the person and no tabs, and reads one line in full", async () => {
    openInbox();
    await mount(createElement(InboxPanel));
    expect(document.querySelector("[role=tablist], [data-inbox-tab]")).toBeNull();
    const listed = () => [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")].map((row) => row.dataset.inboxRow);
    expect(listed()).toEqual([approvalRow.id, questionRow.id, messageRow.id, reportRow.id]);
    expect(listed(), "a settled line is not listed again").not.toContain(settledRow.id);
    expect([...document.querySelectorAll<HTMLElement>("[data-inbox-row] [data-inbox-waits]")].map((dot) => dot.closest<HTMLElement>("[data-inbox-row]")!.dataset.inboxRow)).toEqual([approvalRow.id, questionRow.id]);
    expect(document.querySelector(`[data-inbox-row="${approvalRow.id}"]`)!.hasAttribute("data-unread")).toBe(true);
    await click(`[data-inbox-row="${messageRow.id}"] button`);
    expect(document.querySelector(`[data-inbox-reading="${messageRow.id}"]`)?.textContent).toContain("The launch moved to Friday.");
    expect(server.calls, "it is read after a moment on screen, not at once").not.toContainEqual({ path: `/api/inbox/${messageRow.id}/read`, method: "POST" });
    expect(document.querySelector("textarea"), "a message that waits on an answer takes a reply").not.toBeNull();
    await click('[aria-label="Back to the list"]');
    expect(listed()).toEqual([approvalRow.id, questionRow.id, messageRow.id, reportRow.id]);
  });

  it("answers an ask from its row through the copy's own card, as the chat's buttons do, and marks news done", async () => {
    openInbox();
    await mount(createElement(InboxPanel));
    await click(`[data-inbox-row="${approvalRow.id}"] [data-inbox-action="allow"]`);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "inbox", requestId: "req-approval", behavior: "allow" }));
    await click(`[data-inbox-row="${questionRow.id}"] [data-inbox-action="close"]`);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "inbox", requestId: "req-question", behavior: "answer" }));
    await click(`[data-inbox-row="${reportRow.id}"] [data-inbox-action="done"]`);
    expect(server.calls).toContainEqual({ path: `/api/inbox/${reportRow.id}/done`, method: "POST" });
    expect(document.querySelector(`[data-inbox-row="${reportRow.id}"]`), "it leaves the list at once").toBeNull();
  });

  it("marks every unread line read from one control that only shows while something is unread, and answers no ask", async () => {
    openInbox();
    await mount(createElement(InboxPanel));
    const rowIds = () => [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")].map((row) => row.dataset.inboxRow);
    const unreadIds = () => [...document.querySelectorAll<HTMLElement>("[data-inbox-row][data-unread]")].map((row) => row.dataset.inboxRow);
    expect(unreadIds()).toEqual([approvalRow.id, messageRow.id, reportRow.id]);
    expect(document.querySelector("[data-inbox-mark-all]")!.textContent).toBe("Mark all as read");
    await click("[data-inbox-mark-all]");
    expect(server.calls).toContainEqual({ path: "/api/inbox/read-all", method: "POST" });
    expect(unreadIds()).toEqual([]);
    expect(rowIds(), "the finished work leaves the list, the rest stays").toEqual([approvalRow.id, questionRow.id, messageRow.id]);
    expect(document.querySelector(`[data-inbox-row="${approvalRow.id}"] [data-inbox-action="allow"]`), "the ask still waits on its answer").not.toBeNull();
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest" }));
    expect(server.calls.filter((call) => /\/(done)$/.test(call.path))).toEqual([]);
    expect(currentInbox()!.rows.map((row) => [row.id, row.tab])).toEqual(server.view!.rows.map((row) => [row.id, row.tab]));
    expect(document.querySelector("[data-inbox-mark-all]"), "nothing is unread").toBeNull();
  });

  it("keeps the control out of an inbox with nothing unread", async () => {
    shown(inboxView([{ ...approvalRow, unread: false }, { ...messageRow, unread: false }]));
    openInbox();
    await mount(createElement(InboxPanel));
    expect(document.querySelector("[data-inbox-row]")).not.toBeNull();
    expect(document.querySelector("[data-inbox-mark-all]")).toBeNull();
  });

  it("opens the conversation a finished notice came from when the person clicks it", async () => {
    const notice: InboxRow = { ...reportRow, id: "line-notice", origin: { botId: "reporter", threadId: "rep-daily", title: "Daily digest", messageId: "m-report" } };
    shown(inboxView([notice]));
    openInbox();
    await mount(createElement(InboxPanel), [{ id: "reporter", name: "Reporter", color: "orange" } as Bot]);
    await click(`[data-inbox-row="${notice.id}"] button`);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "revealThread", threadId: "rep-daily" }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "focusMessage", threadId: "rep-daily", messageId: "m-report" }));
    expect(document.querySelector(`[data-inbox-reading="${notice.id}"]`), "it is not read in the panel").toBeNull();
  });

  it("keeps what it took out of the list where the person can find it again", async () => {
    setAdvancedMode(true);
    shown(inboxView([approvalRow, { ...reportRow, tab: "done" }]));
    openInbox();
    await mount(createElement(InboxPanel));
    const listed = () => [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")].map((row) => row.dataset.inboxRow);
    expect(listed(), "a settled line is not listed again").toEqual([approvalRow.id]);
    await click("[data-inbox-done-toggle]");
    expect(listed()).toEqual([approvalRow.id, reportRow.id]);
  });

  it("is a sheet at phone width", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
    openInbox();
    await mount(createElement(InboxPanel));
    expect(document.querySelector('[data-inbox-panel="sheet"]')).not.toBeNull();
    expect(document.querySelector('[data-inbox-panel="side"]')).toBeNull();
  });

  it("keeps pinned, read and done work behind Show earlier in Simple mode on a desktop, without search or filters for a short list", async () => {
    const reporter = {
      id: "reporter", name: "Reporter", threadId: "rep-main", tasks: [
        { threadId: "rep-pin", title: "Pinned digest", createdAt: 0, updatedAt: INBOX_NOW, pinned: true },
        { threadId: "rep-old", title: "Older digest", createdAt: 0, updatedAt: INBOX_NOW - 60_000 },
      ],
    } as unknown as Bot;
    shown(inboxView([approvalRow, { ...reportRow, tab: "done" }]));
    openInbox();
    await mount(createElement(InboxPanel), [reporter]);
    const panel = document.querySelector<HTMLElement>("[data-inbox-panel]")!;
    expect(panel.querySelector('input[type="search"]')).toBeNull();
    for (const earlier of ["[data-inbox-thread-filter]", "[data-inbox-pinned]", "[data-inbox-finished]", "[data-inbox-done]", "[data-inbox-pin]"]) expect(panel.querySelector(earlier), earlier).toBeNull();
    const toggle = panel.querySelector<HTMLElement>("[data-inbox-earlier-toggle]")!;
    expect(toggle.textContent).toBe("Show earlier");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await click("[data-inbox-earlier-toggle]");
    expect(toggle.getAttribute("aria-controls")).toBe(panel.querySelector("[data-inbox-earlier]")!.id);
    expect(panel.querySelector("[data-pinned-title]")?.textContent).toBe("Pinned digest");
    expect(panel.querySelector("[data-inbox-finished]")?.textContent).toContain("Older digest");
    expect(panel.querySelector("[data-inbox-done-toggle]")).not.toBeNull();
    expect(panel.querySelector("[data-inbox-thread-filter]"), "two conversations need no filter").toBeNull();
  });

  it("shows a pinned conversation once, and counts none of its finished work", async () => {
    setAdvancedMode(true);
    const reporter = {
      id: "reporter", name: "Reporter", threadId: "rep-main", tasks: [
        { threadId: "rep-daily", title: "Daily digest", createdAt: 0, updatedAt: INBOX_NOW, pinned: true, unread: true },
        { threadId: "rep-old", title: "Older digest", createdAt: 0, updatedAt: INBOX_NOW - 60_000, pinned: true },
      ],
    } as unknown as Bot;
    shown(inboxView([{ ...reportRow, unread: true }]));
    openInbox();
    await mount(createElement(InboxPanel), [reporter]);
    expect([...document.querySelectorAll("[data-pinned-title]")].map((el) => el.textContent)).toEqual(["Daily digest", "Older digest"]);
    const active = [...document.querySelectorAll("[data-inbox-active] button")].map((button) => button.textContent).join(" ");
    expect(active, "the pinned section already shows it").not.toContain("Daily digest");
    const finished = [...document.querySelectorAll("[data-inbox-finished] button")].map((button) => button.textContent).join(" ");
    expect(finished).not.toContain("Older digest");
    expect(document.querySelector("[data-inbox-tab-count]"), "finished work is Activity, which has no number").toBeNull();
  });
});

describe("the inbox's card in the chat", () => {
  const lines = (ids: string[]) => createElement("div", null, ...ids.map((id) => createElement(InboxCardSlot, { key: id, threadId: "inbox", messageId: id })));

  it("sits once, under the newest line that needed the person, and opens the inbox", async () => {
    await mount(lines([settledRow.id, reportRow.id, messageRow.id, questionRow.id, approvalRow.id]));
    expect(document.querySelectorAll("[data-inbox-card]")).toHaveLength(1);
    expect(document.querySelector('[data-inbox-card="open"]')!.getAttribute("aria-label")).toBe("2 need you · 2 for your info");
    expect([...document.querySelectorAll("[data-inbox-card] [data-inbox-row]")].map((row) => (row as HTMLElement).dataset.inboxRow)).toEqual([approvalRow.id, questionRow.id]);
    expect([...document.querySelectorAll('[data-inbox-card] [data-inbox-action="allow"]')].filter((button) => !button.closest("[data-inbox-row]")),
      "the line the card sits under answers on its own card").toEqual([]);
    await click('[data-inbox-card] [data-inbox-choice="Pricing"]');
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "inbox", requestId: "req-question", behavior: "answer", message: "Pricing" }));
    await click('[data-inbox-card] header button');
    expect(currentInboxPanel()).toMatchObject({ open: true, reading: null });
    await mount(createElement(InboxCardSlot, { threadId: "elsewhere", messageId: approvalRow.id }));
    expect(document.querySelector("[data-inbox-card]"), "never in another conversation").toBeNull();
  });

  it("shrinks to one line when nothing waits, and moves under a new ask once it lands", async () => {
    const caughtUp = inboxView([messageRow, reportRow, { ...settledRow }]);
    shown({ ...caughtUp, anchor: settledRow.id });
    await mount(lines([settledRow.id, reportRow.id, messageRow.id]));
    expect(document.querySelector('[data-inbox-card="caught-up"]')?.textContent).toContain("All caught up · 2 for your info");
    const later = { ...approvalRow, id: "line-later" };
    await act(async () => { shown({ ...inboxView([later, messageRow, reportRow, settledRow]), anchor: later.id }); });
    await mount(lines([settledRow.id, reportRow.id, messageRow.id, later.id]));
    const cards = document.querySelectorAll("[data-inbox-card]");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.getAttribute("data-inbox-card")).toBe("open");
  });
});

describe("the inbox's card in the team layout", () => {
  const under = (id: string) => mount(createElement(InboxCardSlot, { threadId: "inbox", messageId: id }), [], { config: { team: { id: "acme", name: "Acme" }, features: { teamLayout: true } } as AppState["config"] });

  it("is not drawn while only the line it sits under waits, or nothing does", async () => {
    shown({ ...inboxView([messageRow, reportRow, settledRow]), anchor: settledRow.id });
    await under(settledRow.id);
    expect(document.querySelector("[data-inbox-card]")).toBeNull();
    await act(async () => { shown({ ...inboxView([approvalRow, settledRow]), anchor: approvalRow.id }); });
    await under(approvalRow.id);
    expect(document.querySelector("[data-inbox-card]")).toBeNull();
  });

  it("still holds what waits outside that line", async () => {
    await under(approvalRow.id);
    expect(document.querySelector("[data-inbox-card='open']")).not.toBeNull();
  });
});

describe("answer buttons in the asking bot's colour", () => {
  const reporter = { id: "reporter", name: "Reporter", color: "orange" } as Bot;
  /** The answer under a line, not the quick action on the row itself. */
  const answer = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find((button) => !button.closest("[data-inbox-row]"))!;
  const own = (selector: string) => {
    const button = answer(selector);
    expect(button.className.split(" ")).toContain(BOT_BUTTON);
    expect(button.style.getPropertyValue("--bot-button")).toBe(botButtonTone("orange").fill);
    expect(button.style.getPropertyValue("--bot-button-ink")).toBe(botButtonTone("orange").ink);
  };

  it("paints Allow on the chat's card and in the panel in the colour of the bot the line is from", async () => {
    shown({ ...inboxView(), anchor: questionRow.id });
    await mount(createElement(InboxCardSlot, { threadId: "inbox", messageId: questionRow.id }), [reporter]);
    own('[data-inbox-card] [data-inbox-action="allow"]');
    expect(answer('[data-inbox-card] [data-inbox-action="deny"]').className.split(" ")).not.toContain(BOT_BUTTON);
    openInbox({ reading: approvalRow.id });
    await mount(createElement(InboxPanel), [reporter]);
    own('[data-inbox-reading] [data-inbox-action="allow"]');
  });

  it("keeps the plain primary for a teammate's line and for a bot this app does not know", async () => {
    openInbox({ reading: messageRow.id });
    await mount(createElement(InboxPanel), [reporter]);
    const send = document.querySelector<HTMLElement>('[data-inbox-reading] button[type="submit"]')!;
    expect(send.className.split(" ")).not.toContain(BOT_BUTTON);
    expect(send.className.split(" ")).toContain("bg-accent");
    shown({ ...inboxView(), anchor: questionRow.id });
    await mount(createElement(InboxCardSlot, { threadId: "inbox", messageId: questionRow.id }));
    expect(answer('[data-inbox-card] [data-inbox-action="allow"]').className.split(" ")).not.toContain(BOT_BUTTON);
  });
});

describe("keeping the list live", () => {
  function Loader({ version }: { version: string }) {
    useInboxLoader(version);
    return null;
  }

  it("reads the list again whenever what it depends on changes", async () => {
    const task = (inboxChangedAt?: number, openAsks?: number) => [{ id: "bens-chief", tasks: [{ threadId: "inbox", inbox: true as const, ...(inboxChangedAt ? { inboxChangedAt } : {}), ...(openAsks ? { openAsks } : {}) }] }];
    expect(inboxVersion([{ id: "solo", tasks: [{ threadId: "t1" }] }]), "nothing is anyone's inbox off a team").toBeNull();
    const first = inboxVersion(task(5, 2));
    expect(inboxVersion(task(6, 2))).not.toBe(first);
    expect(inboxVersion(task(5, 1))).not.toBe(first);
    await mount(createElement(Loader, { version: first! }));
    await settle();
    const reads = () => server.calls.filter((call) => call.path === "/api/inbox").length;
    expect(reads()).toBe(1);
    await mount(createElement(Loader, { version: first! }));
    await settle();
    expect(reads(), "the same version reads nothing").toBe(1);
    await mount(createElement(Loader, { version: inboxVersion(task(6, 1))! }));
    await settle();
    expect(reads()).toBe(2);
  });
});

describe("the inbox's bot and status filters", () => {
  const minutes = (count: number) => INBOX_NOW - count * 60_000;
  const ada = {
    id: "ada", name: "Ada", threadId: "ada-main", tasks: [
      { threadId: "ada-run", title: "Ada running", createdAt: 0, updatedAt: minutes(1), busy: true },
      { threadId: "ada-ask", title: "Ada asking", createdAt: 0, updatedAt: minutes(2), activity: "waiting-on-you" },
      { threadId: "ada-done", title: "Ada finished", createdAt: 0, updatedAt: minutes(500) },
    ],
  } as unknown as Bot;
  const ben = {
    id: "ben", name: "Ben", threadId: "ben-main",
    tasks: Array.from({ length: 10 }, (_, index) => ({ threadId: `ben-${index}`, title: `Ben finished ${index}`, createdAt: 0, updatedAt: minutes(10 + index) })),
  } as unknown as Bot;
  const titles = (section: string) => [...document.querySelectorAll<HTMLElement>(`[${section}] button[title]:not([data-inbox-pin])`)].map((row) => row.querySelector("span.min-w-0 > span")?.textContent ?? row.textContent);
  const choose = (selector: string, value: string) => pickOption(document.querySelector(selector)!, value);
  const shown = (selector: string) => selectTrigger(document.querySelector(selector))?.textContent;

  it("lists every bot that has a conversation, and keeps the lists whole until the person picks", async () => {
    setAdvancedMode(true);
    openInbox();
    await mount(createElement(InboxPanel), [ada, ben]);
    await openSelect(document.querySelector("[data-inbox-filter-owner]")!);
    const owners = menuOptions().map((option) => option.textContent);
    await act(async () => { selectTrigger(document.querySelector("[data-inbox-filter-owner]"))!.click(); });
    expect(owners).toEqual(["All bots and rooms", "Ada", "Ben"]);
    expect(titles("data-inbox-active")).toEqual(["Ada asking", "Ada running"]);
    expect(titles("data-inbox-finished"), "the newest ten").toEqual(Array.from({ length: 10 }, (_, index) => `Ben finished ${index}`));
  });

  it("shows one bot's conversations, including a finished one older than the newest ten", async () => {
    setAdvancedMode(true);
    openInbox();
    await mount(createElement(InboxPanel), [ada, ben]);
    await choose("[data-inbox-filter-owner]", "bot:ada");
    expect(titles("data-inbox-active")).toEqual(["Ada asking", "Ada running"]);
    expect(titles("data-inbox-finished")).toEqual(["Ada finished"]);
    await choose("[data-inbox-filter-status]", "waiting");
    expect(titles("data-inbox-active")).toEqual(["Ada asking"]);
    expect(document.querySelector("[data-inbox-finished]"), "finished conversations are not waiting").toBeNull();
    await choose("[data-inbox-filter-status]", "finished");
    expect(document.querySelector("[data-inbox-active] button[title]")).toBeNull();
    expect(titles("data-inbox-finished")).toEqual(["Ada finished"]);
  });

  it("says when nothing matches, and clears both pickers from there", async () => {
    setAdvancedMode(true);
    openInbox();
    await mount(createElement(InboxPanel), [ada, ben]);
    await choose("[data-inbox-filter-owner]", "bot:ben");
    await choose("[data-inbox-filter-status]", "working");
    expect(document.querySelector("[data-inbox-filter-empty]")?.textContent).toContain("No conversations match these filters.");
    expect(shown("[data-inbox-filter-owner]"), "the picker shows the choice in force").toBe("Ben");
    await click("[data-inbox-filter-empty] button");
    expect(document.querySelector("[data-inbox-filter-empty]")).toBeNull();
    expect(shown("[data-inbox-filter-owner]")).toBe("All bots and rooms");
    expect(shown("[data-inbox-filter-status]")).toBe("Any status");
    expect(titles("data-inbox-active")).toEqual(["Ada asking", "Ada running"]);
  });
});
