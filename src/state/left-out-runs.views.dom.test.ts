// @vitest-environment happy-dom
// Every other place that needs a run's conversation, with the run left out of the first list.
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ threads: {} as Record<string, object>, asked: [] as string[], activity: [] as object[], apps: [] as object[] }));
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
    if (path === "/api/presence/active") return { ok: true, returned: true, open: { botId: "bot", threadId: Object.keys(server.threads).at(-1) } };
    return path === "/api/published-apps" ? { apps: server.apps } : {};
  }) };
});
vi.mock("@/lib/live-events", async (original) => ({ ...await original<typeof import("@/lib/live-events")>(), listenLiveFrames: () => () => {} }));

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
