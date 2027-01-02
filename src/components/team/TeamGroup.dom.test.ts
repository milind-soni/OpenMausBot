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
const { ForkPanel } = await import("../ForkPanel");
const { RoomFeedView } = await import("../room-feed/RoomFeedView");
const { feedStamps, feedVoice, TeamFeedRow } = await import("./TeamFeedRow");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setAdvancedMode } = await import("@/lib/interface-mode");
const { closeRoomPanel } = await import("@/lib/room-panel");
const { setLocale, t } = await import("@/lib/i18n");
const { setInboxHome } = await import("@/state/inbox");
const { liveReplies, noteLiveReplyEvent, noteLiveReplyMessage, resetLiveReplies } = await import("@/state/live-reply");
const { newestLine } = await import("./GroupNews");
const { postTitle, wordsOf } = await import("./post-title");
const { heldBy } = await import("./live-answer");
const { setTeamPeople } = await import("@/state/team-people");

const bot = (id: string, name: string, extra: Partial<Bot> = {}) => ({ id, threadId: `t_${id}`, name, title: "", description: "", color: "teal", notifications: true, unread: false, busy: false, messages: [], tasks: [], modelSelection: { instanceId: "test", model: "m" }, ...extra }) as unknown as Bot;
const bots = [bot("scout", "Scout"), bot("payroll", "Payroll")];
const NOW = Date.now() - 60_000;
const says = (id: string, text: string, who: { bot: string } | { person: string }): Message => ({ id, kind: "text", at: NOW, text,
  ...("bot" in who ? { role: "bot", from: { botId: who.bot, name: who.bot, color: "teal" } } : { role: "user", sender: { id: `p_${who.person.toLowerCase()}`, name: who.person } }) }) as Message;
const room = (extra: Partial<Group> = {}): Group => ({ id: "room", threadId: "main", name: "Launch week", memberIds: ["scout", "payroll"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [], tasks: [{ threadId: "main", title: "Main", createdAt: 1 }], ...extra }) as Group;
const summary = (threadId: string, extra: Partial<RoomThreadSummary> = {}): RoomThreadSummary => ({ threadId, first: { text: `about ${threadId}`, at: NOW, speaker: { person: { id: "p_dan", name: "Dan" } } }, replies: 0, lastReplyAt: null, repliers: [], ...extra });

let root: Root, host: HTMLDivElement, summaries: RoomThreadSummary[] | null, work: object[] = [];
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
const writers = () => all("[data-feed-writer]").map((one) => one.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Tests run at a loopback address, where a page needs no network.
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("https://team.example/");
  work = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => String(input).includes("/api/board") ? Promise.resolve(new Response(JSON.stringify({ items: work, you: "p_ada" }), { headers: { "content-type": "application/json" } })) : String(input).includes("/threads/summary")
    ? Promise.resolve(new Response(JSON.stringify(summaries ? { threads: summaries } : { error: "no" }), { status: summaries ? 200 : 500, headers: { "content-type": "application/json" } }))
    : new Promise(() => {}));
  localStorage.clear();
  setLocale("en");
  setAdvancedMode(false);
  dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); closeRoomPanel(); setTeamPeople(null); resetLiveReplies(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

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
    expect(q("[data-group-pill]")!.textContent).toBe("Everyone");
  });
  it("leaves out what the server wrote in a person's place", async () => {
    await chat({ messages: [{ ...says("1", "Give a clear result", { person: "x" }), sender: { name: "Handoff" } } as Message, says("2", "Done", { bot: "scout" })] });
    expect(all("[data-chat-bubble]").map((one) => one.textContent)).toEqual(["Done"]);
    expect(names()).toEqual(["Scout"]);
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
  it("says its own words in a new language", async () => {
    const row = { threadId: "a", speaker: { person: { id: "p_dan", name: "Dan" } }, text: "hello", at: NOW, replies: 2, lastReplyAt: null, repliers: [], mark: null, working: false, workingBotId: null };
    const same = { row, bots, viewer: null, now: NOW, open: false, onOpen: vi.fn(), actions: { onMarkUnread: vi.fn(), onDelete: vi.fn() }, mayDelete: false };
    await show(createElement(TeamFeedRow, same));
    expect(q("[data-feed-replies]")!.textContent).toBe("2 replies");
    setLocale("de");
    await show(createElement(TeamFeedRow, same));
    expect(q("[data-feed-replies]")!.textContent).toBe(t("room.feed.replyMany", { count: 2 }));
    expect(q("[data-feed-replies]")!.textContent).not.toBe("2 replies");
  });
  it("puts a time over the first post and over one after a quiet spell", () => {
    const at = (minutes: number) => ({ at: NOW + minutes * 60_000 }) as never;
    expect(feedStamps([at(0), at(1), at(40), at(41)])).toEqual([true, false, true, false]);
  });
  it("draws every post as a card with its writer, the reader's own too", async () => {
    await feed([summary("a"), summary("b"), summary("c", { first: { text: "mine", at: NOW, speaker: { person: { id: "p_ada", name: "Ada" } } } })]);
    expect(writers()).toEqual(["Dan", "Dan", "You"]);
    expect(all("article")).toHaveLength(3);
  });
  it("shows a title only where it says more than the post's own words", async () => {
    const titled = (title: string, text: string) => feed([summary("a", { first: { text, at: NOW, speaker: { person: { id: "p_dan", name: "Dan" } } } })], { tasks: [{ threadId: "a", title, createdAt: 1 } as GroupTask] });
    await titled("Plan the spring offsite", "@Scout can you look at venues?");
    expect(q("[data-feed-title]")!.textContent).toBe("Plan the spring offsite");
    for (const [title, words] of [["Can you look at…", "Can you  look at venues\nfor May?"], ["New task", "Hi"], ["New thread", "Hi"]] as const) expect(postTitle(title, words), title).toBeNull();
  });
  it("opens from a press anywhere on the card, but not from a link in it", async () => {
    await feed([summary("a", { first: { text: "see [the plan](https://example.com/plan)", at: NOW, speaker: { botId: "scout" } } })]);
    const link = q<HTMLAnchorElement>("[data-feed-words] a")!;
    link.addEventListener("click", (event) => event.preventDefault());
    await act(async () => link.click());
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "openForkPanel" }));
    await act(async () => q("[data-feed-words]")!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "openForkPanel", threadId: "a" }));
  });
  it("leaves a field in a card, a sheet over it and a menu being closed to themselves", async () => {
    const opened = () => dispatch.mock.calls.some(([action]) => action.type === "openForkPanel");
    const table = ["| Town | Rooms |", "| --- | --- |", ...Array.from({ length: 9 }, (_, at) => `| Town ${at} | ${at} |`)].join("\n");
    await feed([summary("a", { first: { text: table, at: NOW, speaker: { botId: "scout" } } }), summary("b")]);
    const field = q<HTMLInputElement>("[data-feed-words] input")!;
    await act(async () => field.click());
    expect(opened()).toBe(false);
    await act(async () => q(`[data-feed-words] [aria-label="${t("table.expand")}"]`)!.click());
    const sheet = document.querySelector<HTMLElement>("dialog td")!;
    expect(host.contains(sheet)).toBe(false);
    await act(async () => sheet.click());
    expect(opened()).toBe(false);
    const words = q("[data-feed-thread=b] [data-feed-words]")!;
    const press = () => act(async () => { words.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); words.click(); });
    await act(async () => q("[data-feed-thread=a] [aria-haspopup=menu]")!.click());
    await press();
    expect([opened(), q("[role=menu]")]).toEqual([false, null]);
    await press();
    expect(opened()).toBe(true);
  });
  it("never shows what an attachment or a quote is stored as", () => {
    for (const title of ['<attached-file path="/tmp/a.pdf" name="a.pdf" />', "<attached-image path=\"/tmp/pictures/one-very-long…", '<pasted-text index="1">', "<!--omb-citation-v1:eyJraW5kIjoiY2l0YXRpb24iLCJ2ZXJz…"]) expect(postTitle(title, ""), title).toBeNull();
    expect(postTitle("Review the contract", wordsOf({ text: '<attached-file path="/tmp/a.pdf" name="a.pdf" />' }, false))).toBe("Review the contract");
  });
  it("gives the focus back to the post whose replies are closed", async () => {
    summaries = [summary("a"), summary("b")];
    const group = room({ tasks: ["a", "b"].map((threadId) => ({ threadId, title: threadId, createdAt: 1 }) as GroupTask) });
    await show([createElement(RoomFeedView, { key: "feed", group }), createElement(ForkPanel, { key: "replies" })], { groups: [group], config: { team: { id: "acme", name: "Acme" }, features: { teamLayout: true, roomFeed: true } },
      forkPanel: { kind: "group", ownerId: "room", threadId: "b", messages: [], activeLeafId: null, loading: false, loadId: "", loadFailed: false } });
    await act(async () => q("[data-thread-close]")!.click());
    await act(async () => { await new Promise((done) => setTimeout(done, 40)); });
    expect(document.activeElement).toBe(q("[data-feed-thread=b] [data-feed-replies]"));
  });
  it("copies the post or its last reply", async () => {
    const offered = async () => {
      await act(async () => q("[aria-haspopup=menu]")!.click());
      return all("[role=menuitem]").map((one) => one.textContent);
    };
    await feed([summary("a", { replies: 1, lastReplyAt: NOW, latest: [{ text: "Friday works", at: NOW, speaker: { botId: "scout" } }] })]);
    expect(await offered()).toEqual(["Reply", "Copy message", "Copy last reply", "Mark as unread"]);
  });
  it("asks for a post, and says how a bot is asked where one must be called", async () => {
    const box = () => q<HTMLTextAreaElement>("[data-room-feed-composer] textarea")!;
    await feed([summary("a")]);
    expect([box().placeholder, box().getAttribute("aria-label")]).toEqual(["New post · @ to ask a bot", "New post · @ to ask a bot"]);
    await feed([summary("a")], { defaultResponder: { kind: "everyone" } });
    expect(box().placeholder).toBe("New post");
    await feed([summary("a")], { memberIds: [] });
    expect(box().placeholder).toBe("New post");
  });
  it("draws a message, the last answer to it and how many there are, and opens them", async () => {
    await feed([summary("a", { replies: 2, lastReplyAt: NOW, latest: [{ text: "first", at: NOW, speaker: { botId: "payroll" } }, { text: "It is **ready**", at: NOW, speaker: { botId: "scout" } }] })]);
    expect(writers()).toEqual(["Dan", "Scout"]);
    expect(q("[data-feed-answer] strong")!.textContent).toBe("ready");
    expect(q("[data-feed-replies]")!.textContent).toContain("2 replies");
    await act(async () => q("[data-feed-replies]")!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "openForkPanel", threadId: "a" }));
  });
  it("shows who replied once more than one did", async () => {
    const [scout, payroll] = [{ botId: "scout" }, { botId: "payroll" }];
    const latest = [{ text: "Yes", at: NOW, speaker: scout }];
    await feed([summary("a", { replies: 3, lastReplyAt: NOW, latest, repliers: [scout, payroll, scout] }), summary("b", { replies: 1, lastReplyAt: NOW, latest, repliers: [scout] })]);
    expect(q("[data-feed-thread=a] [data-feed-repliers]")!.children).toHaveLength(2);
    expect(q("[data-feed-thread=b] [data-feed-repliers]")).toBeNull();
  });
  it("counts even the one reply it shows whole", async () => {
    await feed([summary("a", { replies: 1, lastReplyAt: NOW, latest: [{ text: "Friday works", at: NOW, speaker: { botId: "scout" } }] })]);
    expect(q("[data-feed-answer]")!.textContent).toBe("Friday works");
    expect(q("[data-feed-replies]")!.textContent).toContain("1 reply");
  });
  it("draws an answer as it is written, and once when it is saved", async () => {
    const tasks = (working: boolean) => ({ tasks: [{ threadId: "a", title: "a", createdAt: 1, working, busyBotId: working ? "scout" : null, updatedAt: working ? 1 : 2 }] as GroupTask[] });
    await feed([summary("a")], tasks(true));
    await act(async () => noteLiveReplyEvent({ type: "content.delta", streamKind: "assistant_text", eventId: "e1", threadId: "a", turnId: "t1", itemId: "i1", botId: "scout", delta: "Friday works " } as never));
    expect(q("[data-feed-answer]")!.textContent).toContain("Friday");
    expect(writers()).toEqual(["Dan", "Scout"]);
    await act(async () => noteLiveReplyMessage("a", { id: "m9", role: "bot", kind: "text", itemId: "i1" }));
    await feed([summary("a", { replies: 1, lastReplyAt: NOW, latest: [{ id: "m9", text: "Friday works", at: NOW, speaker: { botId: "scout" } }] })], tasks(false));
    await act(async () => { await new Promise((done) => setTimeout(done, 450)); });
    expect(all("[data-feed-answer]").map((one) => one.textContent)).toEqual(["Friday works"]);
    expect(liveReplies("a")).toEqual([]);
  });
  it("shows what a bot left in place of an answer, and where one waits before anyone spoke", async () => {
    await feed([summary("a", { excuse: { speaker: { botId: "scout" }, at: NOW, tool: { name: "The limit is reached.", ok: false } } }),
      summary("b", { first: null }), summary("c", { excuse: { speaker: { botId: "scout" }, at: NOW, tool: { name: "error: Not logged in · Please run /login", ok: false, setup: true } } })],
    { tasks: [{ threadId: "a", title: "a", createdAt: 1 }, { threadId: "b", title: "b", createdAt: 1, activity: "waiting-on-you" }, { threadId: "c", title: "c", createdAt: 1 }] as GroupTask[] });
    expect(q("[data-feed-thread=a] [data-feed-answer]")!.textContent).toBe("The limit is reached.");
    expect(q("[data-feed-thread=c] [data-feed-answer]")!.textContent).toBe("Scout's AI isn't connected. An admin can connect it.");
    expect(q("[data-feed-thread=b] [data-feed-state]")!.textContent).toBe("Waiting for you…");
    expect(q("[data-feed-thread=b] :is([data-feed-words], [data-feed-writer])")).toBeNull();
  });
  it("says whom work is for on the post that gave it, until it is called off", async () => {
    const given = (threadId: string, key: string, name: string, state = "ready") => ({ threadId, groupId: "room", title: threadId, state, needs: [], labels: {}, attempts: 0, createdBy: { kind: "person", id: "p_dan", name: "Dan" }, createdAt: 1, updatedAt: 1, forPerson: { key, name } });
    work = [given("a", "p_bob", "Bob Chen"), given("b", "p_ada", "Ada Reyes"), given("c", "p_bob", "Bob Chen", "cancelled")];
    await feed([summary("a"), summary("b"), summary("c"), summary("d")]);
    expect(["a", "b", "c", "d"].map((id) => q(`[data-feed-thread=${id}] [data-feed-work-for]`)?.textContent)).toEqual(["For Bob Chen", "For you", undefined, undefined]);
  });
  it("says what arrives to a screen reader, not what was there", async () => {
    await feed([summary("a")]);
    expect(q("[data-group-news]")!.textContent).toBe("");
    const tasks = ["a", "b"].map((threadId) => ({ threadId, title: threadId, createdAt: 1, updatedAt: 5 }) as GroupTask);
    await feed([summary("a"), summary("b", { first: { text: "Lunch is at **one**", at: NOW + 5, speaker: { person: { id: "p_dan", name: "Dan" } } } })], { tasks });
    await act(async () => { await new Promise((done) => setTimeout(done, 450)); });
    expect(q("[data-group-news]")!.textContent).toBe("Dan: Lunch is at one");
  });
  it("reads a cut answer's start, and offers the rest", async () => {
    await feed([summary("a", { replies: 1, lastReplyAt: NOW, latest: [{ text: "See **the rep", clipped: true, at: NOW, speaker: { botId: "scout" } }] })]);
    expect(q("[data-feed-answer]")!.textContent).toMatch(/…$/);
    expect(q("[data-feed-replies]")!.textContent).toContain("1 reply");
  });
  it("offers a reply where nobody answered", async () => {
    await feed([summary("a")]);
    expect(q("[data-feed-replies]")!.textContent).toBe("Reply");
    expect(host.textContent).not.toMatch(/thread/i);
  });
  it("shows no work while the browser is offline, in its place nothing else", async () => {
    await feed([summary("a", { replies: 2, lastReplyAt: NOW })], { tasks: [{ threadId: "a", title: "a", createdAt: 1, working: true } as GroupTask] });
    expect(q("[data-feed-state]")?.textContent).toBe("Working…");
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    expect(q("[data-feed-state]")).toBeNull();
    expect(q("[data-feed-replies]")!.textContent).toContain("2 replies");
  });
  it("marks what is new and what waits for the person", async () => {
    const task = { threadId: "a", title: "a", createdAt: 1, unread: true } as GroupTask;
    await feed([summary("a", { replies: 1, lastReplyAt: NOW, latest: [{ text: "Yes", at: NOW, speaker: { botId: "scout" } }] })], { tasks: [task] });
    expect(q("[data-feed-mark=unread]")!.dataset.feedThread).toBe("a");
    expect(q("[data-feed-replies] [role=img]")!.getAttribute("aria-label")).toBe("Unread");
    await feed(summaries, { tasks: [{ ...task, manualUnread: true }] });
    expect(q("[data-feed-replies] [role=img]")!.getAttribute("aria-label"), "marked by hand").toBe("Unread");
  });
  it("opens a long feed on its newest messages, each with its writer", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(9_000);
    const rows = Array.from({ length: 60 }, (_, at) => summary(`t${at}`, { first: { text: `${at}`, at: NOW + at, speaker: { person: { id: at % 3 ? "p_dan" : "p_eve", name: at % 3 ? "Dan" : "Eve" } } } }));
    await feed(rows);
    const drawn = all("[data-feed-thread]");
    expect(drawn.map((row) => row.dataset.feedThread)).toEqual(rows.slice(-40).map((row) => row.threadId));
    expect(drawn.map((row) => row.querySelector("[data-feed-writer]")?.textContent)).toEqual(rows.slice(-40).map((row) => (row.first!.speaker as { person: { name: string } }).person.name));
  });
  it("offers another try when it could not be read, and reads it again once the browser is back online", async () => {
    await feed(null);
    expect(q("[role=alert]")!.textContent).toBe("Couldn't load this group chat. Try again");
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    summaries = [summary("spare")];
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
    expect(q("[role=alert]")).toBeNull();
    expect(q("[data-feed-thread=spare]")).not.toBeNull();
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

it("says nothing aloud for the reader's own line, and drops the streamed words a saved answer replaced", () => {
  const row = { threadId: "a", speaker: { person: { id: "p_ada", name: "Ada" } }, text: "Hi", at: 5, replies: 0, lastReplyAt: null, repliers: [], mark: null, working: false, workingBotId: null } as const;
  expect(newestLine([{ ...row, repliers: [] }], "p_ada", bots)).toEqual({ at: 5, said: null });
  expect(heldBy([{ id: "m2" }], [{ key: "one", savedAs: "m1" }, { key: "two", savedAs: "m2" }, { key: "three" }])).toEqual(["one", "two"]);
});
it("knows the reader's own line by their key, and an unnamed one as theirs", () => {
  expect(feedVoice({ person: { id: "p_ada", name: "Ada" } }, "p_ada", bots)).toBe("own");
  expect(feedVoice({ person: {} }, "p_ada", bots)).toBe("own");
  expect(feedVoice({ person: { id: "p_dan", name: "Dan" } }, "p_ada", bots)).toMatchObject({ name: "Dan" });
  expect(feedVoice({ botId: "gone" }, "p_ada", bots)).toMatchObject({ name: "A bot" });
});
