// @vitest-environment happy-dom
// The real provider, its live stream and display preference, and a fake server answering in the real one's order.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";
import type { Action, AppState, BotAnnouncement, Message } from "./store";
import { botShowsUnread } from "@/lib/bot-unread";
import { openTaskRow } from "./thread-navigation";
import { LAST_CONVERSATION_KEY } from "@/lib/last-conversation";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}
class FixtureNotification {
  static permission = "granted";
  static shown: FixtureNotification[] = [];
  onclick: (() => void) | null = null;
  constructor(readonly title: string) { FixtureNotification.shown.push(this); }
}

// Scout was left on "left-behind" (an unread routine reply); the person last wrote in "main-chat"; "finished" is the notification's.
const elsewhere: BotAnnouncement = {
  id: "other", threadId: "other-chat", name: "Other", title: "", description: "", notifications: true, unread: false,
  color: "blue", modelSelection: { instanceId: "fake", model: "m" }, tasks: [{ threadId: "other-chat", title: "Chat", createdAt: 1 }],
};
const scout: BotAnnouncement = {
  id: "scout", threadId: "left-behind", mainThreadId: "main-chat", name: "Scout", title: "", description: "",
  notifications: true, unread: true, color: "green", modelSelection: { instanceId: "fake", model: "m" },
  tasks: [
    { threadId: "left-behind", title: "Routine report", createdAt: 1, unread: true },
    { threadId: "main-chat", title: "Main chat", createdAt: 2 },
    { threadId: "finished", title: "Side job", createdAt: 3, unread: true },
  ],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const requests: Array<{ path: string; body?: string }> = [];
let server: BotAnnouncement;
let firstBot = "other";
let configAfter = 0;
let state: AppState;
let dispatch: (action: Action) => void;

const { StoreProvider, useStore, openBot, openBotRow, openThread, visibleMessages } = await import("./store");
const { useDesktopNotificationOpens, useExternalChatLinks } = await import("@/hooks/use-external-chat-links");
const { landOnSearchHit } = await import("@/lib/focus-message");
const { threadsWhenTreeHidden } = await import("@/components/SidebarBotActivity");
const { setAdvancedMode } = await import("@/lib/interface-mode");
const { setShowThreads } = await import("@/lib/thread-preferences");

let root: Root;
let pauseSwitch: ((response: Response) => Promise<Response>) | undefined;
let transcript: Message[] = [];
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const stream = () => FixtureEventSource.opened.at(-1)!;
const announcedThen = (body: unknown) => new Promise<Response>((resolve) => setTimeout(() => {
  stream().send({ kind: "bot", bot: structuredClone(server) });
  setTimeout(() => resolve(json(body)), 0);
}, 0));

function Probe() {
  ({ state, dispatch } = useStore());
  useExternalChatLinks(state, dispatch);
  useDesktopNotificationOpens(state, dispatch);
  return null;
}

beforeAll(() => {
  // Use persistent browser-like storage even on Node versions without it.
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("Notification", FixtureNotification);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    requests.push({ path, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (path.startsWith("/api/bots?")) {
      const bots = [elsewhere, server].sort((bot) => bot.id === firstBot ? -1 : 0);
      return Promise.resolve(json({ bots: bots.map((bot) => ({ ...bot, messages: [] })), groups: [] }));
    }
    const switched = path.match(/^\/api\/bots\/scout\/tasks\/([\w-]+)/);
    if (switched && init?.method === "POST") {
      if (!server.tasks!.some((task) => task.threadId === switched[1])) return Promise.resolve(json({ error: "no such task" }, 404));
      // Like store.switchTask: announce the switch, then answer with the snapshot taken then.
      server = { ...server, threadId: switched[1]! };
      const snapshot = { bot: { ...structuredClone(server), messages: [...transcript], activeLeafId: transcript.at(-1)?.id } };
      if (!pauseSwitch) return announcedThen(snapshot);
      stream().send({ kind: "bot", bot: server });
      return pauseSwitch(json(snapshot));
    }
    if (path === "/api/bots/scout/read" && init?.method === "POST") {
      const { threadId } = JSON.parse(String(init.body));
      const tasks = server.tasks!.map((task) => task.threadId === threadId ? { ...task, unread: false, lastReadMessageId: transcript.at(-1)?.id } : task);
      server = { ...server, tasks, unread: tasks.some((task) => task.unread) };
      return announcedThen({ bot: structuredClone(server) });
    }
    if (path.startsWith("/api/routines?since=")) return Promise.resolve(json({ routines: [], runs: [] }));
    if (path === "/api/webhooks") return Promise.resolve(json({ webhooks: [], attempts: [] }));
    if (path === "/api/instances") return Promise.resolve(json({ instances: [] }));
    if (path === "/api/config") return new Promise((resolve) => setTimeout(() => resolve(json({})), configAfter));
    return Promise.resolve(json({}));
  });
});
afterAll(() => vi.unstubAllGlobals());
async function launch(early: () => void = () => {}) {
  server = structuredClone(scout);
  // A previous scenario must not decide which bot this launch restores.
  localStorage.setItem(LAST_CONVERSATION_KEY, firstBot);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  flushSync(early);
  await settle();
  stream().send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
}
beforeEach(async () => {
  pauseSwitch = undefined;
  transcript = [];
  firstBot = "other";
  await launch();
  expect(state.selectedId).toBe("other");
  expect(server.threadId).toBe("left-behind");
  requests.length = 0;
  FixtureNotification.shown.length = 0;
});
afterEach(() => flushSync(() => root.unmount()));

const threadsShown = async (shown: boolean) => {
  flushSync(() => { setAdvancedMode(true); setShowThreads(shown); });
  await settle();
};
const sent = () => requests.map((request) => request.body ? `${request.path} ${request.body}` : request.path);
const reads = () => requests.filter((request) => request.path === "/api/bots/scout/read").map((request) => JSON.parse(request.body!).threadId);
const scoutNow = () => state.bots.find((bot) => bot.id === "scout")!;
const unread = (threadId: string) => scoutNow().tasks!.find((task) => task.threadId === threadId)!.unread;

describe("live updates during a thread switch", () => {
  const question: Message = { id: "question", role: "user", kind: "text", at: 10, text: "Status?" };
  const reply: Message = { id: "reply", parentId: question.id, role: "bot", kind: "text", at: 20, text: "Delivered" };
  const ids = () => visibleMessages(scoutNow()).map((message) => message.id);
  const flush = () => flushSync(() => dispatch({ type: "connected", value: true }));

  async function begin(threadId: string, answered = false) {
    await threadsShown(true);
    transcript = answered ? [question, reply] : [question];
    server = { ...server, unread: answered, tasks: server.tasks!.map((task) => ({ ...task, unread: answered && task.threadId === threadId })) };
    for (const message of transcript) stream().send({ kind: "message", threadId, message });
    stream().send({ kind: "bot", bot: server });
    flush();
    const captured = Promise.withResolvers<Response>();
    const gate = Promise.withResolvers<Response>();
    pauseSwitch = (response) => {
      captured.resolve(response);
      pauseSwitch = undefined;
      return gate.promise;
    };
    flushSync(() => dispatch({ type: "switchTask", botId: "scout", threadId }));
    const snapshot = await captured.promise;
    flush();
    expect(scoutNow().switchingTo).toBe(threadId);
    return async (response = snapshot) => {
      gate.resolve(response);
      await vi.waitFor(() => expect(scoutNow().switchingTo).toBeUndefined());
    };
  }

  it.each([["left-behind", true], ["left-behind", false], ["finished", true]] as const)(
    "shows the unread reply in %s when the switch response comes after the reply: %s", async (threadId, late) => {
      const finish = await begin(threadId);
      flushSync(() => dispatch({ type: "select", id: "other" }));
      if (!late) await finish();
      transcript.push(reply);
      stream().send({ kind: "message", threadId, message: reply });
      flush();
      if (threadId === "left-behind") expect(ids()).toEqual(["question", "reply"]);
      if (late) await finish();
      server = { ...server, unread: true, tasks: server.tasks!.map((task) => task.threadId === threadId ? { ...task, unread: true, updatedAt: 20 } : task) };
      stream().send({ kind: "bot", tasksPartial: true, bot: { ...server, tasks: server.tasks!.filter((task) => task.threadId === threadId) } });
      flush();
      expect(botShowsUnread(scoutNow())).toBe(true);
      expect(reads()).toEqual([]);
      flushSync(() => openTaskRow(dispatch, scoutNow(), threadId));
      expect(scoutNow().threadId).toBe(threadId);
      expect(reads()).toEqual([threadId]);
      expect(unread(threadId)).toBe(false);
      expect(ids()).toEqual(["question", "reply"]);
    },
  );

  it("keeps the acknowledged read cursor after leaving before the snapshot lands", async () => {
    const finish = await begin("left-behind", true);
    await vi.waitFor(() => expect(scoutNow().tasks![0].lastReadMessageId).toBe("reply"));
    expect(unread("left-behind")).toBe(false);
    flushSync(() => dispatch({ type: "select", id: "other" }));
    await finish();
    expect(botShowsUnread(scoutNow())).toBe(false);
    expect(scoutNow().tasks![0].lastReadMessageId).toBe("reply");
    flushSync(() => openTaskRow(dispatch, scoutNow(), "left-behind"));
    expect(reads()).toEqual(["left-behind"]);
    expect(ids()).toEqual(["question", "reply"]);
  });

  it("does not greet as new what the person has on screen when only the bot itself changed", async () => {
    server = { ...server, tasks: server.tasks!.map((task) => ({ ...task, unread: task.threadId === "left-behind" })) };
    stream().send({ kind: "bot", bot: structuredClone(server) });
    flush();
    flushSync(() => openTaskRow(dispatch, scoutNow(), "left-behind"));
    expect(unread("left-behind")).toBe(false);
    const motion = state.mascotMotion?.nonce;
    // The read is still on its way, so the server's bot says unread, and the frame carries no conversation.
    stream().send({ kind: "bot", tasksPartial: true, bot: { ...server, name: "Scout 2", unread: true, tasks: [] } });
    flush();
    expect(scoutNow()).toMatchObject({ name: "Scout 2", unread: false });
    expect(state.mascotMotion?.nonce).toBe(motion);
  });

  it.each(["reply", "manual mark"])("keeps a later unread %s after the read", async (source) => {
    const threadId = "left-behind";
    const finish = await begin(threadId, true);
    await vi.waitFor(() => expect(scoutNow().tasks![0].lastReadMessageId).toBe("reply"));
    flushSync(() => dispatch({ type: "select", id: "other" }));
    const heldUnread = source === "manual mark" ? "reply" : undefined;
    if (!heldUnread) stream().send({ kind: "message", threadId, message: { ...reply, id: "later", parentId: "reply", at: 30 } });
    const task = { ...server.tasks![0], unread: true, heldUnread, updatedAt: heldUnread ? 20 : 30 };
    stream().send({ kind: "bot", tasksPartial: true, bot: { ...server, unread: true, tasks: [task] } });
    flush();
    await finish();
    expect(botShowsUnread(scoutNow())).toBe(true);
    expect(scoutNow().tasks![0].lastReadMessageId).toBe("reply");
    expect(scoutNow().tasks![0].heldUnread).toBe(heldUnread);
    expect(ids()).toEqual(heldUnread ? ["question", "reply"] : ["question", "reply", "later"]);
  });

  it.each([false, true])("keeps the snapshot reply unless a later branch is selected (later switch: %s)", async (switchAgain) => {
    const threadId = "left-behind";
    const finish = await begin(threadId, true);
    const branch = { ...reply, id: "B", at: 30 };
    const child = { ...reply, id: "C", parentId: "B", at: 40 };
    stream().send({ kind: "message", threadId, message: branch });
    stream().send({ kind: "thread", threadId, activeLeafId: "B" });
    stream().send({ kind: "message", threadId, message: child });
    flush();
    expect(ids()).toEqual(["question", "B", "C"]);
    const snapshot = json({ bot: { ...server, messages: [question, reply, branch, child], activeLeafId: "C" } });
    if (switchAgain) {
      stream().send({ kind: "thread", threadId, activeLeafId: reply.id });
      stream().send({ kind: "message", threadId, message: child });
      flush();
    }
    await finish(snapshot);
    expect(scoutNow().messages.map((message) => message.id)).toEqual(["question", "reply", "B", "C"]);
    expect(ids()).toEqual(switchAgain ? ["question", "reply"] : ["question", "B", "C"]);
  });

  it("replays patches and the selected branch in order without duplicating messages", async () => {
    const threadId = "left-behind";
    const finish = await begin(threadId);
    stream().send({ kind: "message", threadId, message: reply });
    stream().send({ kind: "message", threadId, message: reply });
    stream().send({ kind: "message", threadId, message: { ...reply, id: "alternate" } });
    stream().send({ kind: "message.patch", threadId, message: { ...reply, id: "alternate", text: "Updated" } });
    stream().send({ kind: "thread", threadId, activeLeafId: "alternate" });
    flush();
    await finish();
    expect(scoutNow().messages.map((message) => message.id)).toEqual(["question", "reply", "alternate"]);
    expect(ids()).toEqual(["question", "alternate"]);
    expect(visibleMessages(scoutNow()).at(-1)?.text).toBe("Updated");
  });

  it("keeps the live reply and drops pending replay on a failed switch", async () => {
    const threadId = "left-behind";
    const finish = await begin(threadId);
    stream().send({ kind: "message", threadId, message: reply });
    flush();
    await finish(json({ error: "no such task" }, 404));
    expect(ids()).toEqual(["question", "reply"]);
    expect(state.backgroundThreadEvents[threadId]).toBeUndefined();
  });
});

async function followNotification() {
  const frame: ServerFrame = { kind: "notify", notification: { id: "n1", at: 1, read: false, kind: "done", botId: "scout", botName: "Scout", threadId: "finished", title: "Scout finished", body: "Side job done." } };
  stream().send(frame, "run:1");
  await settle();
  expect(FixtureNotification.shown).toHaveLength(1);
  FixtureNotification.shown[0]!.onclick!();
  await settle();
}

describe("following a notification", () => {
  it("opens its thread by the switch alone while threads are hidden, leaving the reply the bot was left on unread", async () => {
    await threadsShown(false);
    await followNotification();
    expect(sent().filter((request) => request.startsWith("/api/bots/scout/tasks/finished"))).toHaveLength(1);
    expect(reads()).toEqual(["finished"]);
    expect(scoutNow().threadId).toBe("finished");
    expect(unread("finished")).toBe(false);
    expect(unread("left-behind")).toBe(true);
    expect(server.tasks!.find((task) => task.threadId === "left-behind")!.unread).toBe(true);
  });

  it("selects the bot first while threads are shown, as it always has", async () => {
    await threadsShown(true);
    await followNotification();
    expect(state.revealThread?.threadId, "the thread it landed on is shown in the sidebar").toBe("finished");
    expect(reads()).toEqual(["left-behind", "finished"]);
    expect(sent().filter((request) => request.startsWith("/api/bots/scout/tasks/finished"))).toHaveLength(1);
    expect(scoutNow().threadId).toBe("finished");
    expect(unread("finished")).toBe(false);
  });

  it("opens the brief in MausBot's chat while MausBot is hidden from the sidebar", async () => {
    await threadsShown(true);
    server = { ...server, defaultBot: {}, sidebarHidden: true };
    stream().send({ kind: "bot", bot: structuredClone(server) });
    await settle();
    expect(scoutNow().sidebarHidden).toBe(true);
    stream().send({ kind: "notify", notification: { id: "n2", at: 2, read: false, kind: "brief", botId: "scout", botName: "Scout", threadId: "main-chat", title: "Scout", body: "Your brief" } }, "run:2");
    await settle();
    FixtureNotification.shown.at(-1)!.onclick!();
    await settle();
    expect(state.selectedId).toBe("scout");
    expect(scoutNow().threadId).toBe("main-chat");
  });

  it("leaves the thread a failed switch stayed on as the one on screen", async () => {
    await threadsShown(false);
    server = { ...server, tasks: server.tasks!.filter((task) => task.threadId !== "finished") };
    await followNotification();
    expect(scoutNow().threadId).toBe("left-behind");
    expect(state.notice).toEqual({ kind: "thread-gone", botName: null });
    expect(reads()).toEqual([]);
    stream().send({ kind: "bot", bot: structuredClone(server) });
    await settle();
    expect(reads()).toEqual(["left-behind"]);
  });
});

describe("opening a bot with threads hidden", () => {
  it("opens its main thread from its row and leaves the thread it was left on unread, with an activity row", async () => {
    await threadsShown(false);
    flushSync(() => openBot(dispatch, scoutNow(), false));
    await settle();
    expect(sent().filter((request) => request.startsWith("/api/bots/scout/tasks/main-chat"))).toHaveLength(1);
    expect(reads()).toEqual([]);
    expect(scoutNow().threadId).toBe("main-chat");
    expect(unread("left-behind")).toBe(true);
    expect(threadsWhenTreeHidden(scoutNow(), {}).map((task) => task.threadId).filter((id) => id !== scoutNow().threadId))
      .toEqual(expect.arrayContaining(["left-behind", "finished"]));
  });

  it("lands on a search hit in another thread by the switch alone, with the whole thread", async () => {
    await threadsShown(false);
    await landOnSearchHit({
      botId: "scout", threadId: "finished", messageId: "hit",
      snippet: "the side job is done", matchStart: 4, matchLength: 8, onActivePath: true,
    }, state, dispatch, false);
    await settle();
    expect(sent().filter((request) => request.startsWith("/api/bots/scout/tasks/"))).toEqual(["/api/bots/scout/tasks/finished {}"]);
    expect(reads()).toEqual(["finished"]);
    expect(unread("left-behind")).toBe(true);
    expect(state.focusMessage).toMatchObject({ threadId: "finished", messageId: "hit" });
  });
});

describe("a click on a bot's message", () => {
  it("lands from a row on the unread thread its dot is about, and reads only that thread", async () => {
    await threadsShown(false);
    flushSync(() => openBotRow(dispatch, scoutNow(), false, false));
    await settle();
    expect(state.selectedId).toBe("scout");
    expect(scoutNow().threadId).toBe("finished");
    expect(reads()).toEqual(["finished"]);
    expect(unread("left-behind")).toBe(true);
  });

  it("lands from the bell on a thread another bot opened, over Settings, and the thread's row is revealed", async () => {
    await threadsShown(true);
    flushSync(() => dispatch({ type: "toggleAppSettings", open: true }));
    expect(state.appSettingsOpen).toBe(true);
    flushSync(() => { openThread(dispatch, { botId: "scout", threadId: "finished" }, state, true); });
    await settle();
    expect(state.appSettingsOpen).toBe(false);
    expect(state.selectedId).toBe("scout");
    expect(scoutNow().threadId).toBe("finished");
    expect(state.revealThread?.threadId).toBe("finished");
  });

  it("says a thread is gone instead of landing silently on some other chat", async () => {
    await threadsShown(false);
    let found = true;
    flushSync(() => { found = openThread(dispatch, { botId: "scout", threadId: "deleted" }, state, false); });
    await settle();
    expect(found).toBe(false);
    expect(state.notice).toEqual({ kind: "thread-gone", botName: "Scout" });
  });
});

describe("launching the app on a bot", () => {
  async function relaunch(shown: boolean, early?: () => void) {
    flushSync(() => root.unmount());
    flushSync(() => { setAdvancedMode(true); setShowThreads(shown); });
    firstBot = "scout";
    requests.length = 0;
    await launch(early);
  }

  it("opens its main thread while threads are hidden, leaving the reply the bot was left on unread", async () => {
    await relaunch(false);
    expect(state.selectedId).toBe("scout");
    const switches = sent().filter((request) => request.startsWith("/api/bots/scout/tasks/"));
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatch(/^\/api\/bots\/scout\/tasks\/main-chat\b/);
    expect(reads()).toEqual([]);
    expect(scoutNow().threadId).toBe("main-chat");
    expect(unread("left-behind")).toBe(true);
    expect(threadsWhenTreeHidden(scoutNow(), {}).map((task) => task.threadId)).toContain("left-behind");
  });

  it("moves nowhere behind a Skills window opened while it was starting, so the window stays", async () => {
    await relaunch(false, () => dispatch({ type: "showSkills" }));
    expect(state.selectedId).toBe("scout");
    expect(sent().some((request) => request.startsWith("/api/bots/scout/tasks/"))).toBe(false);
    expect(state.skillsFinder).toEqual({ botId: undefined });
  });

  it("keeps the bot where it was while threads are shown, as it always has", async () => {
    await relaunch(true);
    expect(state.selectedId).toBe("scout");
    expect(sent().some((request) => request.startsWith("/api/bots/scout/tasks/"))).toBe(false);
    expect(scoutNow().threadId).toBe("left-behind");
  });

  describe("for a click on a notification or a link", () => {
    async function openedFor(asked: { notification?: { botId: string; threadId: string }; link?: string }, slowConfig = 0) {
      configAfter = slowConfig;
      vi.stubGlobal("ogb", {
        onChatLink: (open: (link: string) => void) => { if (asked.link) open(asked.link); return () => {}; },
        desktopNotifications: { onOpen: (open: (target: object) => void) => { if (asked.notification) open(asked.notification); return () => {}; } },
      });
      try {
        await relaunch(false);
        await new Promise((resolve) => setTimeout(resolve, slowConfig));
        await settle();
      } finally {
        configAfter = 0;
        vi.stubGlobal("ogb", undefined);
      }
    }
    const shown = () => [state.selectedId, state.bots.find((bot) => bot.id === state.selectedId)?.threadId];

    it.each([
      ["the bot's current chat", { notification: { botId: "scout", threadId: "left-behind" } }, "left-behind"],
      ["another of its chats", { notification: { botId: "scout", threadId: "finished" } }, "finished"],
      ["its main chat", { notification: { botId: "scout", threadId: "main-chat" } }, "main-chat"],
      ["a linked chat", { link: "openmausbot://thread/left-behind?bot=scout" }, "left-behind"],
      ["a linked bot, at its main chat", { link: "openmausbot://bot/scout" }, "main-chat"],
    ])("stays on %s, whether the config answers with the bots or after them", async (_what, asked, threadId) => {
      for (const slowConfig of [0, 60]) {
        await openedFor(asked, slowConfig);
        expect(shown(), `config after ${slowConfig} ms`).toEqual(["scout", threadId]);
        expect(server.threadId).toBe(threadId);
      }
    });

    it("stays on another bot's chat, and leaves the bot it started on where it was", async () => {
      await openedFor({ notification: { botId: "other", threadId: "other-chat" } });
      expect(shown()).toEqual(["other", "other-chat"]);
      expect(server.threadId).toBe("left-behind");
    });

    it("stays on another bot whose chat is gone, and says so", async () => {
      await openedFor({ notification: { botId: "other", threadId: "deleted" } });
      expect(shown()).toEqual(["other", "other-chat"]);
      expect(state.notice).toEqual({ kind: "thread-gone", botName: "Other" });
    });

    it.each([
      ["notification", { notification: { botId: "deleted", threadId: "deleted-chat" } }, { kind: "thread-gone", botName: null }],
      ["link", { link: "openmausbot://bot/deleted" }, { kind: "bot-gone", botName: null }],
    ])("starts as ever when the bot of the %s is gone, and says so", async (_what, asked, notice) => {
      await openedFor(asked);
      expect(shown()).toEqual(["scout", "main-chat"]);
      expect(state.notice).toEqual(notice);
    });
  });
});
