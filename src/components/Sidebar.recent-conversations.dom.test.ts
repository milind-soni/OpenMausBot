// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PHONE_LAYOUT } from "@/lib/use-media-query";
import { setLocale } from "@/lib/i18n";
import { BotEditorStore, initialState, reducer, type Action, type Bot, type Group } from "@/state/store";
import { Sidebar } from "./Sidebar";

vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: false, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));

const bot = (id: string, section: string, activityAt: number): Bot => ({
  id, name: id, section, threadId: `${id}-main`, title: "", description: "", color: "green", unread: false,
  notifications: true, messages: [], modelSelection: { instanceId: "test", model: "test" },
  tasks: [{ threadId: `${id}-main`, title: `${id} main`, createdAt: 1, lastThreadOrderAt: activityAt }],
});
const room: Group = {
  id: "room", name: "Launch room", memberIds: [], defaultResponder: { kind: "auto" }, bulletin: "", unread: false,
  threadId: "room-main", section: "Launch", createdAt: 1, messages: [],
  tasks: [{ threadId: "launch-plan", title: "Launch plan", createdAt: 2, updatedAt: 20 }],
};
const dispatch = vi.fn();
const onClose = vi.fn();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  localStorage.clear();
  // The recent list is drawn in Advanced mode.
  localStorage.setItem("omb-advanced-mode", "1");
  setLocale("en");
  dispatch.mockClear();
  onClose.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(bots: Bot[], state: Partial<typeof initialState> = {}) {
  await act(async () => root.render(createElement(BotEditorStore, {
    value: {
      state: { ...initialState, connected: true, bots, groups: [room], selectedId: "Scout", activeView: "chat", ...state },
      dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {},
    },
    children: createElement(Sidebar, { open: true, onClose }),
  })));
}
const rows = () => [...host.querySelectorAll<HTMLButtonElement>("button[data-sidebar-recent-thread]")];
const order = () => rows().map((row) => row.dataset.sidebarRecentThread);
const departmentOrder = () => [...host.querySelectorAll<HTMLElement>("[data-sidebar-section-id]")].map((section) => section.dataset.sidebarSectionId);

it.each([false, true])("shows cross-department activity and opens the exact conversation (phone=%s)", async (phone) => {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const match = matchMedia(query);
    Object.defineProperty(match, "matches", { value: phone && query === PHONE_LAYOUT });
    return match;
  });
  const scout = bot("Scout", "Research", 10);
  const builder = bot("Builder", "Engineering", 30);
  builder.tasks!.push(
    { threadId: "archived", title: "Archived", createdAt: 100, archivedAt: 0 },
    { threadId: "routine", title: "Routine", createdAt: 100, routineRunId: "run" },
  );
  const hidden = { ...bot("Hidden", "Operations", 100), hidden: true };
  await render([scout, builder, hidden]);

  expect(order()).toEqual(["Builder-main", "launch-plan", "Scout-main"]);
  expect(rows()[2]?.getAttribute("aria-current")).toBe("page");
  const firstDepartment = host.querySelector("[data-sidebar-section-id]")!;
  expect(rows()[0]!.compareDocumentPosition(firstDepartment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const sections = departmentOrder();
  expect(sections).toContain("section:Research");
  expect(sections).toContain("section:Engineering");

  const activeScout = { ...scout, tasks: [{ ...scout.tasks![0]!, lastThreadOrderAt: 40 }] };
  await render([activeScout, builder, hidden]);
  expect(order()).toEqual(["Scout-main", "Builder-main", "launch-plan"]);
  expect(departmentOrder()).toEqual(sections);

  await act(async () => rows()[1]!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "Builder", threadId: "Builder-main", ...(phone ? {} : { preserveSidebar: true }) });
  await act(async () => rows()[2]!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "room", threadId: "launch-plan" });
  expect(onClose).toHaveBeenCalledTimes(phone ? 2 : 0);

  const toggle = host.querySelector<HTMLButtonElement>("[data-sidebar-recent] button[aria-expanded]")!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(order()).toEqual([]);
  await act(async () => toggle.click());
  expect(order()).toEqual(["Scout-main", "Builder-main", "launch-plan"]);
});

it("marks the displayed room thread and clears the previous selection while drafting", async () => {
  const scout = bot("Scout", "Research", 10);
  await render([scout], { newChat: { botId: "Scout", session: 1, held: [] } });
  expect(rows().some((row) => row.hasAttribute("aria-current"))).toBe(false);
  await render([scout], { selectedId: room.id, forkPanel: {
    kind: "group", ownerId: room.id, threadId: "launch-plan", messages: [], activeLeafId: null,
    loading: false, loadId: "load", loadFailed: false,
  } });
  expect(rows().find((row) => row.dataset.sidebarRecentThread === "launch-plan")?.getAttribute("aria-current")).toBe("page");
});

it("marks each recent conversation working, waiting or finished, the way the Inbox's Active Threads do", async () => {
  const scout = bot("Scout", "Research", 10);
  scout.tasks!.push(
    { threadId: "busy", title: "Busy", createdAt: 1, lastThreadOrderAt: 50, busy: true },
    { threadId: "asks", title: "Asks", createdAt: 1, lastThreadOrderAt: 40, activity: "waiting-on-you" },
    { threadId: "queued", title: "Queued", createdAt: 1, lastThreadOrderAt: 35 },
  );
  const workingRoom: Group = { ...room, tasks: [{ threadId: "launch-plan", title: "Launch plan", createdAt: 2, updatedAt: 20, working: true }] };
  await render([scout], { groups: [workingRoom], pendingQueued: { queued: [{ queueId: "q", text: "Next" }] } });
  const status = Object.fromEntries(rows().map((row) => [row.dataset.sidebarRecentThread, row.dataset.sidebarRecentStatus]));
  expect(status).toEqual({ busy: "working", asks: "waiting", queued: "working", "launch-plan": "working", "Scout-main": "finished" });
  const busyRow = rows().find((row) => row.dataset.sidebarRecentThread === "busy")!;
  expect(busyRow.title).toBe("Busy · Scout · Working");
  expect(rows().find((row) => row.dataset.sidebarRecentThread === "Scout-main")!.title).toBe("Scout main · Scout · Finished");
});

it("keeps every working conversation in the list, ahead of newer finished ones", async () => {
  const scout = bot("Scout", "Research", 100);
  scout.tasks!.push(
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ threadId: `done-${n}`, title: `Done ${n}`, createdAt: 1, lastThreadOrderAt: 100 + n })),
    { threadId: "old-busy", title: "Old busy", createdAt: 1, lastThreadOrderAt: 5, busy: true },
    { threadId: "old-queued", title: "Old queued", createdAt: 1, lastThreadOrderAt: 4 },
    ...[1, 2, 3, 4, 5].map((n) => ({ threadId: `busy-${n}`, title: `Busy ${n}`, createdAt: 1, lastThreadOrderAt: 10 + n, activity: "working" as const })),
  );
  await render([scout], { pendingQueued: { "old-queued": [{ queueId: "q", text: "Next" }] } });
  expect(order()).toEqual(["busy-5", "busy-4", "busy-3", "busy-2", "busy-1", "old-busy", "old-queued"]);

  scout.tasks = scout.tasks!.map((task) => ({ ...task, busy: false, activity: undefined }));
  await render([scout]);
  expect(order()).toEqual(["done-6", "done-5", "done-4"]);
  const more = host.querySelector<HTMLButtonElement>("[data-sidebar-recent] div button[aria-expanded]")!;
  expect(more.textContent).toContain("Show 3 more");
  await act(async () => more.click());
  expect(order()).toEqual(["done-6", "done-5", "done-4", "done-3", "done-2", "done-1"]);
});

it("opens a recent chat without revealing its bot or scrolling away from Recents", async () => {
  const builder = bot("Builder", "Engineering", 30);
  builder.tasks!.push({ threadId: "notes", title: "Notes", createdAt: 1 });
  const bots = [bot("Scout", "Research", 10), builder];
  const state = { ...initialState, bots, selectedId: "Scout", appSettingsOpen: true,
    revealThread: { threadId: "Scout-main", nonce: 1 } };
  await render(bots, state);
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  dispatch.mockClear();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-sidebar-recent-thread="Builder-main"]')!.click());
  let next: typeof initialState = state;
  for (const [action] of dispatch.mock.calls) {
    next = reducer(next, action as Action);
    expect(next.revealThread?.threadId).not.toBe("Builder-main");
  }
  expect(next).toMatchObject({ selectedId: "Builder", activeView: "chat", appSettingsOpen: false, revealThread: null });
  await render(next.bots, next);
  expect(host.querySelector('button[aria-label*="Builder"][aria-expanded]')?.getAttribute("aria-expanded")).toBe("false");
  expect(scroll).not.toHaveBeenCalled();
});

it("keeps selected and waiting rows visible beyond the preview, and identifies a generic thread by its bot", async () => {
  const scout = bot("Scout", "Research", 1);
  const rest = [2, 3, 4, 5].map((at) => bot(`Bot ${at}`, "Research", at));
  scout.tasks![0]!.title = "Main";
  await render([scout, ...rest], { groups: [] });
  expect(rows().at(-1)?.getAttribute("aria-current")).toBe("page");
  expect(rows().at(-1)?.querySelector("bdi")?.textContent).toBe("Scout");
  const waiting = { ...scout, tasks: [{ ...scout.tasks![0]!, activity: "waiting-on-you" as const }] };
  await render([waiting, ...rest], { groups: [], selectedId: "Bot 5" });
  expect(rows().at(-1)?.dataset.sidebarRecentStatus).toBe("waiting");
});
