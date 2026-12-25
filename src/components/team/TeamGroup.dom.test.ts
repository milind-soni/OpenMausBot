// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppState, Bot, Group, GroupTask, InstanceInfo, Message } from "@/state/store";
import type { RoomThreadSummary } from "../../../shared/room-threads";

vi.mock("../DesktopCapabilities", async (original) => ({
  ...await original<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", async (original) => ({
  ...await original<typeof import("@/lib/cloud-guest")>(),
  useCanWriteIn: () => true, useReactor: () => "p_ada", useSpeakerViewer: () => "p_ada",
}));

const { GroupView } = await import("../GroupView");
const { RoomFeedView } = await import("../room-feed/RoomFeedView");
const { feedLines, feedVoice } = await import("./TeamFeedRow");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setAdvancedMode } = await import("@/lib/interface-mode");
const { closeRoomPanel } = await import("@/lib/room-panel");
const { setLocale } = await import("@/lib/i18n");
const { setInboxHome } = await import("@/state/inbox");
const { setTeamPeople } = await import("@/state/team-people");

const bot = (id: string, name: string, extra: Partial<Bot> = {}) => ({ id, threadId: `t_${id}`, name, title: "", description: "", color: "teal", notifications: true, unread: false, busy: false, messages: [], tasks: [], modelSelection: { instanceId: "test", model: "m" }, ...extra }) as unknown as Bot;
const bots = [bot("scout", "Scout"), bot("payroll", "Payroll")];
const NOW = Date.now() - 60_000;
const says = (id: string, text: string, who: { bot: string } | { person: string }): Message => ({ id, kind: "text", at: NOW, text,
  ...("bot" in who ? { role: "bot", from: { botId: who.bot, name: who.bot, color: "teal" } } : { role: "user", sender: { id: `p_${who.person.toLowerCase()}`, name: who.person } }) }) as Message;
const room = (extra: Partial<Group> = {}): Group => ({ id: "room", threadId: "main", name: "Launch week", memberIds: ["scout", "payroll"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [], tasks: [{ threadId: "main", title: "Main", createdAt: 1 }], ...extra }) as Group;
const summary = (threadId: string, extra: Partial<RoomThreadSummary> = {}): RoomThreadSummary => ({ threadId, first: { text: `about ${threadId}`, at: NOW, speaker: { person: { id: "p_dan", name: "Dan" } } }, replies: 0, lastReplyAt: null, repliers: [], ...extra });

let root: Root, host: HTMLDivElement, summaries: RoomThreadSummary[] | null;
const dispatch = vi.fn();
const show = async (view: ReactNode, extra: Record<string, unknown> = {}) => {
  const state = { ...initialState, connected: true, selectedId: "room", activeView: "chat", bots, groups: [], instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" }, capabilities: {} } as unknown as InstanceInfo], config: { team: { id: "acme", name: "Acme" }, features: { teamLayout: true } }, ...extra } as unknown as AppState;
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => { root.render(createElement(BotEditorStore, { value, children: view })); });
  await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
};
const chat = (extra: Partial<Group> = {}) => show(createElement(GroupView, { group: room(extra) }));
const feed = (rows: RoomThreadSummary[] | null, extra: Partial<Group> = {}) => {
  summaries = rows;
  return show(createElement(RoomFeedView, { group: room({ tasks: [...rows ?? [], summary("spare")].map(({ threadId }) => ({ threadId, title: threadId, createdAt: 1 }) as GroupTask), ...extra }) }));
};
const q = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
const names = () => all("[data-said-name]").map((one) => one.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => String(input).includes("/threads/summary")
    ? Promise.resolve(new Response(JSON.stringify(summaries ? { threads: summaries } : { error: "no" }), { status: summaries ? 200 : 500, headers: { "content-type": "application/json" } }))
    : new Promise(() => {}));
  localStorage.clear();
  setLocale("en");
  setAdvancedMode(false);
  dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); closeRoomPanel(); setTeamPeople(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("a group's one conversation", () => {
  it("puts everybody but the reader at the start, named once per run", async () => {
    await chat({ messages: [says("1", "shall we?", { person: "Ada" }), says("2", "yes", { person: "Dan" }), says("3", "on it", { bot: "scout" }), says("4", "done", { bot: "scout" })] });
    expect(names()).toEqual(["Dan", "Scout"]);
    expect(all("[data-chat-bubble]").map((one) => one.dataset.look)).toEqual(["user-bubble", "bot-bubble", "bot-bubble", "bot-bubble"]);
    expect(q("[data-bot-color]")).toBeNull();
  });
  it("offers a handful of things on a message", async () => {
    onTestFinished(setInboxHome(() => {}));
    await chat({ messages: [says("1", "yes", { person: "Dan" }), says("3", "on it", { bot: "scout" })] });
    const offered = async (index: number) => {
      const more = all('[aria-label="Message actions"][aria-haspopup=menu]')[index]!;
      await act(async () => more.click());
      const names = all("[role=menuitem]").map((one) => one.textContent);
      await act(async () => more.click());
      return names;
    };
    expect(await offered(0)).toEqual(["Reply", "Copy message", "Assign work"]);
    expect(await offered(1)).toEqual(["Reply", "Copy message", "Assign work"]);
  });
  it("opens its panel from its name, and the team's own group carries the team's", async () => {
    await chat();
    const pill = q<HTMLButtonElement>("[data-group-pill]")!;
    expect(pill.textContent).toBe("Launch week");
    await act(async () => pill.click());
    expect(q("[data-group-pill]")!.getAttribute("aria-expanded")).toBe("true");
    await chat({ name: "Everyone", defaultKind: "team" });
    expect(q("[data-group-pill]")!.textContent).toBe("Everyone in Acme");
  });
  it("says one sentence while it is empty", async () => {
    await chat();
    expect(q("[data-group-intro]")!.textContent).toBe("Scout and Payroll are here. Type @ to ask one of them.");
    expect(q("h2")).toBeNull();
  });
  it("is as it was with the layout off", async () => {
    await show(createElement(GroupView, { group: room({ messages: [says("1", "on it", { bot: "scout" })] }) }), { config: { team: { id: "acme", name: "Acme" }, features: { teamLayout: false } } });
    expect(q("[data-team-chat]")).toBeNull();
    expect(q("[data-said]")).toBeNull();
    expect(q("[data-group-pill]")).toBeNull();
  });
});

describe("a group's feed", () => {
  it("shows its panel or its replies, whichever was opened last", async () => {
    const replies = { forkPanel: { kind: "group", ownerId: "room", threadId: "a", messages: [], activeLeafId: null, loading: false, loadId: "", loadFailed: false } };
    summaries = [summary("a")];
    const view = createElement(RoomFeedView, { group: room({ tasks: [{ threadId: "a", title: "a", createdAt: 1 } as GroupTask] }) });
    await show(view);
    await act(async () => q("[data-group-pill]")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "closeForkPanel" });
    expect(q("[data-group-pill]")!.getAttribute("aria-expanded")).toBe("true");
    await show(view, replies);
    expect(q("[data-group-pill]")!.getAttribute("aria-expanded")).toBe("false");
  });
  it("names a run once, and starts over after replies", () => {
    const row = (name: string, extra = {}) => ({ threadId: name, speaker: { person: { id: name, name } }, text: "", at: NOW, replies: 0, lastReplyAt: null, repliers: [], mark: null, working: false, workingBotId: null, ...extra }) as never;
    const lines = feedLines([row("Dan"), row("Dan", { replies: 1 }), row("Dan"), row("Ada"), row("p_me", { speaker: { person: { id: "p_me", name: "Me" } } })], "p_me", bots);
    expect(lines.map((line) => line.opens)).toEqual([true, false, true, true, false]);
    expect(lines.map((line) => line.join)).toEqual([{ above: false, below: true }, { above: true, below: false }, ...Array(3).fill({ above: false, below: false })]);
  });
  it("draws a message, the last answer to it and how many there are, and opens them", async () => {
    await feed([summary("a", { replies: 2, lastReplyAt: NOW, latest: [{ text: "first", at: NOW, speaker: { botId: "payroll" } }, { text: "It is **ready**", at: NOW, speaker: { botId: "scout" } }] })]);
    expect(names()).toEqual(["Dan", "Scout"]);
    expect(q("[data-feed-answer] strong")!.textContent).toBe("ready");
    expect(q("[data-feed-replies]")!.textContent).toContain("2 replies");
    await act(async () => q("[data-feed-replies]")!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "openForkPanel", threadId: "a" }));
  });
  it("reads an answer that was cut short as plain words", async () => {
    await feed([summary("a", { replies: 1, lastReplyAt: NOW, latest: [{ text: "See **the rep", clipped: true, at: NOW, speaker: { botId: "scout" } }] })]);
    expect(q("[data-feed-answer] strong")).toBeNull();
    expect(q("[data-feed-answer]")!.textContent).toMatch(/…$/);
  });
  it("says nothing under a message nobody answered", async () => {
    await feed([summary("a")]);
    expect(q("[data-feed-replies]")).toBeNull();
    expect(host.textContent).not.toMatch(/thread/i);
  });
  it("marks what is new and what waits for the person", async () => {
    const tasks = [{ threadId: "a", title: "a", createdAt: 1, unread: true }, { threadId: "spare", title: "", createdAt: 1 }] as GroupTask[];
    await feed([summary("a", { replies: 1, lastReplyAt: NOW })], { tasks });
    expect(q("[data-feed-mark=unread]")!.getAttribute("aria-label")).toBe("Unread");
  });
  it("opens a long feed on its newest messages, each named as it stands in the whole", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(9_000);
    const rows = Array.from({ length: 60 }, (_, at) => summary(`t${at}`, { first: { text: `${at}`, at: NOW + at, speaker: { person: { id: at % 3 ? "p_dan" : "p_eve", name: at % 3 ? "Dan" : "Eve" } } } }));
    await feed(rows);
    const drawn = all("[data-feed-thread]");
    expect(drawn.map((row) => row.dataset.feedThread)).toEqual(rows.slice(-40).map((row) => row.threadId));
    expect(drawn.map((row) => row.querySelector("[data-said-name]")?.textContent ?? null)).toEqual(rows.slice(-40).map((_, at) => [null, "Eve", "Dan"][at % 3]));
  });
  it("offers another try when it could not be read", async () => {
    await feed(null);
    expect(q("[role=alert]")!.textContent).toBe("Could not load this group chat. Try again");
  });
  it("lets a member delete their own message only, and asks first", async () => {
    const mine = summary("mine", { first: { text: "mine", at: NOW, speaker: { person: { id: "p_ada", name: "Ada" } } } });
    const deletes = async (at: number) => {
      const row = all("[data-feed-thread]")[at]!;
      await act(async () => row.querySelector<HTMLElement>("[aria-haspopup=menu]")!.click());
      const item = [...row.querySelectorAll<HTMLElement>("[role=menuitem]")].find((one) => one.textContent === "Delete");
      await act(async () => (item ?? row.querySelector<HTMLElement>("[aria-haspopup=menu]")!).click());
      return Boolean(item);
    };
    await feed([mine, summary("theirs")]);
    expect(await deletes(1)).toBe(false);
    expect(await deletes(0)).toBe(true);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "deleteGroupTask" }));
    await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button, [role=dialog] button")].find((one) => one.textContent === "Delete")!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "deleteGroupTask", groupId: "room", threadId: "mine" });
    setTeamPeople({ people: [], me: null, admin: true, needsYou: [] });
    await feed([mine, summary("theirs")]);
    expect(await deletes(1)).toBe(true);
  });
});

it("knows the reader's own line by their key, and an unnamed one as theirs", () => {
  expect(feedVoice({ person: { id: "p_ada", name: "Ada" } }, "p_ada", bots)).toBe("own");
  expect(feedVoice({ person: {} }, "p_ada", bots)).toBe("own");
  expect(feedVoice({ person: { id: "p_dan", name: "Dan" } }, "p_ada", bots)).toMatchObject({ name: "Dan" });
  expect(feedVoice({ botId: "gone" }, "p_ada", bots)).toMatchObject({ name: "A bot" });
});
