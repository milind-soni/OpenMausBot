// @vitest-environment happy-dom
// Every other place that needs a run's conversation, with the run left out of the first list.
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ threads: {} as Record<string, object>, asked: [] as string[], activity: [] as object[], apps: [] as object[], library: 0 }));
vi.mock("./api", async (original) => {
  const actual = await original<typeof import("./api")>();
  return { ...actual, api: vi.fn(async (path: string) => {
    const threadId = /^\/api\/bots\/bot\/threads\/(.+)$/.exec(path)?.[1];
    if (threadId) {
      server.asked.push(threadId);
      const thread = server.threads[threadId];
      if (!thread) throw new actual.ApiError("no such thread", 404);
      return { thread };
    }
    if (path === "/api/bots/bot?messages=0") return { bot: { id: "bot", threadId: "main", tasks: [main, ...Object.values(server.threads)] } };
    if (path === "/api/bots/bot/library") {
      server.library += 1;
      const threadId = Object.keys(server.threads).at(-1), made = { threadId, messageId: "m", at: 5 };
      return { pages: [{ ...made, title: "Daily list", url: "https://page.example.test/" }, { threadId: "deleted", messageId: "m", at: 4, title: "Old list", url: "https://old.example.test/" }],
        apps: [], files: [{ ...made, attachments: [{ path: "/work/list.pdf", kind: "file", name: "list.pdf" }], links: [] }] };
    }
    if (path === "/api/presence/active") return { ok: true, returned: true, open: { botId: "bot", threadId: Object.keys(server.threads).at(-1) } };
    return path === "/api/published-apps" ? { apps: server.apps } : {};
  }) };
});
vi.mock("@/lib/live-events", async (original) => ({ ...await original<typeof import("@/lib/live-events")>(), listenLiveFrames: () => () => {} }));

import { LibraryTab } from "@/components/bot-panel/LibraryTab";
import { UsageSection } from "@/components/bot-settings/UsageSection";
import { firstReplyPending } from "@/lib/corner-popup";
import { usedBefore } from "@/lib/notices";
import { ActivityPanel } from "@/components/ActivityPanel";
import { GroupView } from "@/components/GroupView";
import { NotificationsPanel } from "@/components/NotificationsPanel";
import { EventDetails } from "@/components/RoutineCalendarPage";
import { PublishedAppsPage } from "@/components/published-apps/PublishedAppsPage";
import { AutomationCaption } from "@/components/RoutineRunCard";
import { goToAppChat } from "@/components/published-apps/LocalAppsSection";
import { useExternalChatLinks } from "@/hooks/use-external-chat-links";
import { usePresence } from "@/hooks/use-presence";
import type { AutomationLine } from "../../packages/phone-protocol/src/routine-run";
import type { LocalApp } from "../../shared/local-apps";
import { initialState, reducer, StoreContext, type Action, type AppState, type Bot, type Group, type Message, type Task } from "./store";
import { StoreRefContext, type StoreRef } from "./store-ref-context";
import { noteDeleted } from "./left-out-runs";
import { useThreadRoutineRun } from "./older-routine-runs";

const main: Task = { threadId: "main", title: "Main", createdAt: 1, busy: false, unread: false };
const bot: Bot = { id: "bot", threadId: "main", name: "Morning", title: "", description: "", notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "claude", model: "m" }, messages: [], tasks: [main], threadCounts: { open: 1, settled: 0, archived: 0, runs: 3, settledMore: 0 } };
let n = 0, id = "", current: AppState, live: (action: Action) => void, actions: Action[], container: HTMLDivElement, root: Root;
const ref: StoreRef = { dispatch: (action) => live(action), state: () => current };
const later = new Promise<never>(() => {});

function Live({ start, view: View }: { start: AppState; view: () => ReactNode }) {
  // As the app's store does: what a dispatch changed can be read right after it.
  const [state, update] = useState(start);
  current = state;
  live = (action) => { actions.push(action); current = reducer(current, action); update(current); };
  return createElement(StoreRefContext.Provider, { value: ref },
    createElement(StoreContext.Provider, { value: { state, dispatch: live, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(View)));
}
const draw = async (view: () => ReactNode, extra: Partial<AppState> = {}) => {
  await act(async () => { root.render(createElement(Live, { start: { ...initialState, hydrated: true, selectedId: "bot", activeView: "chat", bots: [bot], ...extra }, view })); });
  await act(async () => { await Promise.resolve(); });
};
const opened = () => expect(actions).toContainEqual(expect.objectContaining({ type: "switchTask", botId: "bot", threadId: id }));
const press = (found: Element | null | undefined) => act(async () => { (found as HTMLElement).click(); });
const button = (text: string) => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(text));

beforeEach(() => {
  id = `run-${++n}`;
  server.threads = { [id]: { threadId: id, title: "The morning look", createdAt: 1, busy: false, unread: false, routineRunId: "r1" } };
  server.asked = [];
  actions = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn((path: string) => (String(path).includes("/activity?") ? Promise.resolve(Response.json({ rows: server.activity })) : later)));
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const run = () => ({ id: "r1", routineId: "x", routineName: "Morning check", prompt: "Look", target: "bot", botId: "bot", status: "completed", threadId: id, scheduledFor: 1, createdAt: 1, startedAt: 1, finishedAt: 2, durationMinutes: 30 });

it("an automation's run, opened from its details", async () => {
  await draw(() => createElement(EventDetails, { item: { kind: "routine", routine: null, run: run(), at: 1 } as never, bots: current.bots, onClose: vi.fn(), onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn() }), { routineRuns: [run()] as never });
  expect(server.asked).toEqual([id]);
  await press(document.querySelector("button svg.lucide-external-link")?.closest("button"));
  opened();
});

it("a run's line in a room", async () => {
  const message = { id: "m", at: 1, role: "bot", kind: "routine.run", from: { botId: "bot", name: "Morning" }, routineRun: { runId: "r1", routineId: "x", routineName: "Morning check", status: "completed", executionThreadId: id } } as unknown as Message;
  const group: Group = { id: "room", threadId: "room-thread", name: "Launch", memberIds: ["bot"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [message] };
  await draw(() => createElement(GroupView, { group }), { groups: [group], selectedId: "room" });
  expect(server.asked).toEqual([id]);
  await press(button("Open run"));
  opened();
});

it("the line above what a run wrote in a chat", async () => {
  const message = { id: "m", at: 1, role: "bot", kind: "text", text: "All quiet." } as unknown as Message;
  const line = { routineId: "x", runId: "r1", name: "Morning check", trigger: "schedule", executionThreadId: id, scheduledFor: 1 } as AutomationLine;
  await draw(() => createElement(AutomationCaption, { message, line, botId: "bot" }));
  expect(server.asked).toEqual([id]);
  await press(container.querySelector("button"));
  opened();
});

it("the chat that published an app", async () => {
  server.apps = [{ id: "page-1", source: "page", title: "Sales report", url: "https://sales.example.test/", bot: { id: "bot", name: "Morning" }, threadId: id, publishedAt: 1, access: "link", canDelete: true }];
  await draw(() => createElement(PublishedAppsPage));
  await press(container.querySelector(`[aria-label="Ask Morning to change it"]`));
  opened();
});

it("a notification names the run's conversation and opens it", async () => {
  await draw(() => createElement(NotificationsPanel), { notificationsOpen: true, notifications: [{ id: "n1", kind: "done", at: 1, title: "Finished", body: "", botId: "bot", botName: "Morning", threadId: id, read: true }] as never });
  expect(server.asked).toEqual([id]);
  await press(button("The morning look"));
  opened();
});

it("a row in Activity", async () => {
  server.activity = [{ id: "a1", threadId: id, at: Date.now(), kind: "tool", name: "Read the list", tool: "Read", ok: true, outcome: "ran", turnId: "t1" }];
  await draw(() => createElement(ActivityPanel, { bot }));
  for (const candidate of [...container.querySelectorAll("button")].slice(-3)) await press(candidate);
  opened();
});

it("a link from outside that names no bot", async () => {
  let deliver!: (link: string) => void;
  vi.stubGlobal("ogb", { onChatLink: (listener: (link: string) => void) => { deliver = listener; return () => {}; } });
  const source = { hydrated: true, read: () => current }, dispatch = (action: Action) => live(action);
  await draw(() => { useExternalChatLinks(source, dispatch); return null; });
  await act(async () => { deliver(`openmausbot://thread/${id}`); });
  opened();
});

it("the chat a person was sent back to", async () => {
  const source = { hydrated: true, read: () => current }, dispatch = (action: Action) => live(action);
  await draw(() => { usePresence(source as never, dispatch); return null; });
  expect(server.asked).toEqual([id]);
  opened();
});

it("the chat that made a saved app", async () => {
  await draw(() => null);
  await act(async () => { goToAppChat(ref, { id: "app", botId: "bot", threadId: id, chat: true } as unknown as LocalApp); });
  opened();
});

it("the conversation an open run reported in", async () => {
  await draw(() => { useThreadRoutineRun("bot", "open-run"); return null; }, {
    bots: [{ ...bot, tasks: [main, { ...main, threadId: "open-run", routineRunId: "r2" }] }], routineRuns: [{ ...run(), id: "r2", threadId: "open-run", resultsThreadId: id }] as never });
  expect(server.asked).toEqual([id]);
});

it("what a finished run made is in the bot's Library, under the run's name", async () => {
  server.library = 0;
  noteDeleted("bot", ["deleted"]);
  await draw(() => createElement(LibraryTab, { bot: current.bots[0]! }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(container.textContent).toContain("Daily list");
  expect(container.textContent).toContain("list.pdf");
  expect(container.textContent).toContain("The morning look");
  expect(container.textContent, "a conversation the server deleted is not a run left out").not.toContain("Old list");
  expect(server.asked).toEqual([id]);
  expect(server.library, "learning the run's name does not read the Library again").toBe(1);
});

it("a bot's usage counts its finished runs, and says nothing before it has them", async () => {
  const used = (turns: number) => ({ input: 0, output: 0, turns });
  server.threads[id] = { ...server.threads[id], usage: used(40) };
  const counted = { ...bot, tasks: [{ ...main, usage: used(2) }], threadCounts: { ...bot.threadCounts!, runs: 1 } } as Bot;
  let first = "";
  await draw(() => { const view = createElement(UsageSection, { bot: current.bots[0]! }); first ||= container.textContent ?? ""; return view; }, { bots: [counted] });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(first).not.toContain("2");
  expect(container.textContent).toContain("42");
});

it("someone whose bots only ran automations has used the app before", () => {
  const fresh = { hydrated: true as const, bots: [bot], groups: [] };
  expect(firstReplyPending(fresh)).toBe(false);
  expect(usedBefore([bot])).toBe(true);
  // A run seen here since the app opened is held, and says for itself when it was made and whether it answered.
  const seen = { ...bot, tasks: [main, { ...main, threadId: "seen", routineRunId: "r", createdAt: Date.now() + 1000 }], threadCounts: { ...bot.threadCounts!, runs: 1 } } as Bot;
  expect(usedBefore([seen])).toBe(false);
  expect(firstReplyPending({ ...fresh, bots: [seen] })).toBe(true);
});
