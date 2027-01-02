import { afterEach, describe, expect, it, vi } from "vitest";
import { ownChatWaitEnded } from "@/lib/chat-popout";
import { holdMarkedUnread, markVisibleBotThreadsRead, markVisibleGroupThreadsRead, openedBySelect, shownChatHeldUnread } from "./read-visible";
import type { Action, AppState, BotAnnouncement, Group } from "./store";

afterEach(() => vi.unstubAllGlobals());

it("a select opens a chat's own window's chat alone until that chat is on screen, and any thread elsewhere", () => {
  const own = { thread: "side", bot: "bot" };
  expect(openedBySelect("main", own)).toBeUndefined();
  expect(openedBySelect("side", own)).toBe("side");
  expect(openedBySelect(undefined, own)).toBeUndefined();
  expect(openedBySelect("main", null)).toBe("main");
  ownChatWaitEnded();
  expect(openedBySelect("main", own)).toBe("main");
});

it("marks both visible bot threads read while leaving a hidden task unread", () => {
  const bot = { id: "bot", unread: true, tasks: [
    { threadId: "main", unread: true, updatedAt: 10 }, { threadId: "fork", unread: true, updatedAt: 20 }, { threadId: "hidden", unread: true },
  ] } as unknown as BotAnnouncement;
  const state = { selectedId: "bot", activeView: "chat", bots: [{ id: "bot", threadId: "main" }],
    forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork" } } as unknown as AppState;
  const read: Array<[string, number]> = [];
  markVisibleBotThreadsRead(state, bot, true, (_path, threadId, updatedAt) => read.push([threadId, updatedAt]));
  expect(read).toEqual([["main", 10], ["fork", 20]]);
  expect(bot.tasks?.map((task) => task.unread)).toEqual([false, false, true]);
  expect(bot.unread).toBe(true);
});

it("marks the main room and its open fork read", () => {
  const group = { id: "room", unread: true, tasks: [
    { threadId: "main", unread: true }, { threadId: "fork", unread: true }, { threadId: "hidden", unread: true },
  ] } as Partial<Group> & { id: string };
  const state = { selectedId: "room", activeView: "chat", groups: [{ id: "room", threadId: "main" }],
    forkPanel: { kind: "group", ownerId: "room", threadId: "fork" } } as unknown as AppState;
  const read: string[] = [];
  markVisibleGroupThreadsRead(state, group, true, (_path, threadId) => read.push(threadId));
  expect(read).toEqual(["main", "fork"]);
  expect(group.tasks?.map((task) => task.unread)).toEqual([false, false, true]);
  expect(group.unread).toBe(true);
});

describe("a conversation marked unread while it is open", () => {
  const open = (updatedAt: number | null = 10) => ({ selectedId: "bot", activeView: "chat", forkPanel: null,
    bots: [{ id: "bot", threadId: "main", tasks: [{ threadId: "main", updatedAt: updatedAt ?? undefined }] }, { id: "other", threadId: "elsewhere" }] }) as unknown as AppState;
  const announced = (updatedAt = 10, id = "bot", threadId = "main") =>
    ({ id, unread: true, tasks: [{ threadId, unread: true, updatedAt }] }) as unknown as BotAnnouncement;
  const seen = (state: AppState, bot: BotAnnouncement) => {
    const read: string[] = [];
    markVisibleBotThreadsRead(state, bot, true, (_path, threadId) => read.push(threadId));
    return { read, unread: bot.unread, thread: bot.tasks?.[0]?.unread };
  };
  const mark = (state: AppState, botId = "bot") => holdMarkedUnread({ type: "markUnread", botId }, state);
  const act = (action: unknown, state: AppState) => holdMarkedUnread(action as Action, state);

  it("stays unread however often the server announces it", () => {
    const state = open();
    mark(state);
    expect(seen(state, announced())).toEqual({ read: [], unread: true, thread: true });
    expect(seen(state, announced())).toEqual({ read: [], unread: true, thread: true });
    act({ type: "select", id: "bot" }, state);
  });

  it("is read again once a newer message is seen", () => {
    const state = open();
    mark(state);
    expect(seen(state, announced()).read).toEqual([]);
    expect(seen(state, announced(11))).toEqual({ read: ["main"], unread: false, thread: false });
    expect(seen(state, announced(11)).read).toEqual(["main"]);
  });

  it("takes the first announcement as its newest message when the app knows no time for it", () => {
    const state = open(null);
    mark(state);
    expect(seen(state, announced(30)).read).toEqual([]);
    expect(seen(state, announced(30)).read).toEqual([]);
    expect(seen(state, announced(31)).read).toEqual(["main"]);
  });

  it.each([
    ["the person opens another bot", { type: "select", id: "other" }],
    ["the person opens it again", { type: "select", id: "bot" }],
    ["the person switches conversation", { type: "switchTask", botId: "bot", threadId: "second" }],
    ["the person starts a new conversation", { type: "newTask", botId: "bot" }],
    ["the person writes in it", { type: "send", botId: "bot", text: "hello" }],
  ])("is read as before once %s", (_what, action) => {
    const state = open();
    mark(state);
    act(action, state);
    expect(seen(state, announced())).toEqual({ read: ["main"], unread: false, thread: false });
  });

  it("keeps a bot announced without its conversations unread", () => {
    const state = open();
    mark(state);
    const bot = { id: "bot", unread: true } as unknown as BotAnnouncement;
    expect(seen(state, bot)).toMatchObject({ read: [], unread: true });
    act({ type: "select", id: "bot" }, state);
    expect(seen(state, { id: "bot", unread: true } as unknown as BotAnnouncement)).toMatchObject({ read: ["main"], unread: false });
  });

  it("holds nothing for a bot marked while another chat is open: opening it reads it", () => {
    const state = open();
    mark(state, "other");
    const later = { ...state, selectedId: "other" } as AppState;
    expect(seen(later, announced(10, "other", "elsewhere"))).toEqual({ read: ["elsewhere"], unread: false, thread: false });
  });

  it("holds nothing while the chat is not what the person is looking at", () => {
    const state = { ...open(), activeView: "routines" } as unknown as AppState;
    mark(state);
    expect(seen(open(), announced()).read).toEqual(["main"]);
  });

  it("stays unread through what the person does without leaving it", () => {
    const state = open();
    mark(state);
    act({ type: "toggleSidebar" }, state);
    act({ type: "markUnread", botId: "other" }, state);
    expect(seen(state, announced()).read).toEqual([]);
    expect(shownChatHeldUnread(state)).toBe(true);
    act({ type: "select", id: "bot" }, state);
  });

  it.each([
    ["Files", { activeView: "files" }],
    ["Routines", { activeView: "routines" }],
    ["a blank new conversation", { newChat: { session: 1, botId: "bot", held: [] } }],
  ])("is read as before once the person comes back from %s", (_where, away) => {
    const state = open();
    mark(state);
    act({ type: "showChat" }, { ...state, ...away } as unknown as AppState);
    expect(shownChatHeldUnread(state)).toBe(false);
    expect(seen(state, announced())).toEqual({ read: ["main"], unread: false, thread: false });
  });

  it("is held for the window getting focus back only until a newer message is in it", () => {
    const state = open();
    expect(shownChatHeldUnread(state)).toBe(false);
    mark(state);
    expect(shownChatHeldUnread(state)).toBe(true);
    expect(shownChatHeldUnread(open(11))).toBe(false);
    expect(shownChatHeldUnread({ ...state, activeView: "files" } as unknown as AppState)).toBe(false);
    act({ type: "select", id: "bot" }, state);
    expect(shownChatHeldUnread(state)).toBe(false);
  });

  describe("held by the server", () => {
    const heldBy = (updatedAt = 10) => ({ id: "bot", unread: true, tasks: [{ threadId: "main", unread: true, updatedAt, heldUnread: "m1" }] }) as unknown as BotAnnouncement;
    const reloadedPage = async (state: AppState) => {
      vi.resetModules();
      const page = await import("./read-visible");
      const reasons: string[] = [];
      const see = (bot: BotAnnouncement) => {
        page.markVisibleBotThreadsRead(state, bot, true, (_path, threadId, _updatedAt, reason) => reasons.push(`${threadId}:${reason}`));
        return { reasons: [...reasons], unread: bot.unread };
      };
      return { page, see };
    };
    const showing = (bot: BotAnnouncement) => ({ ...open(), bots: [{ id: "bot", threadId: "main", tasks: bot.tasks }] }) as unknown as AppState;

    it("survives a reloaded page and reaches another window that shows the conversation", async () => {
      const state = showing(heldBy());
      const { page, see } = await reloadedPage(state);
      expect(see(heldBy())).toEqual({ reasons: [], unread: true });
      expect(see(heldBy())).toEqual({ reasons: [], unread: true });
      expect(page.shownChatHeldUnread(state), "getting focus back does not read it").toBe(true);
    });

    it("is read once the person opens it again in that page, saying so to the server", async () => {
      const state = showing(heldBy());
      const { page, see } = await reloadedPage(state);
      page.holdMarkedUnread({ type: "select", id: "bot" } as Action, state);
      expect(page.shownChatHeldUnread(state)).toBe(false);
      expect(see(heldBy()).reasons).toEqual(["main:open"]);
    });

    it("ends only for the conversation the person opens, never for a marked one shown beside it", async () => {
      const both = () => ({ id: "bot", unread: true, tasks: [{ threadId: "main", unread: true, updatedAt: 10, heldUnread: "m1" },
        { threadId: "fork", unread: true, updatedAt: 10, heldUnread: "f1" }] }) as unknown as BotAnnouncement;
      const state = { ...showing(both()), forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork" } } as unknown as AppState;
      const { page, see } = await reloadedPage(state);
      page.holdMarkedUnread({ type: "select", id: "bot" } as Action, state);
      expect(see(both())).toEqual({ reasons: ["main:open"], unread: true });
      page.holdMarkedUnread({ type: "switchTask", botId: "bot", threadId: "fork" } as Action, state);
      const mainRead = both();
      mainRead.tasks![0] = { threadId: "main", unread: false, updatedAt: 10 } as never;
      expect(see(mainRead).reasons).toEqual(["main:open", "fork:open"]);
    });

    it("is read as only seen once the server says a newer reply ended it", async () => {
      const after = { id: "bot", unread: true, tasks: [{ threadId: "main", unread: true, updatedAt: 11 }] } as unknown as BotAnnouncement;
      const state = showing(after);
      const { page, see } = await reloadedPage(state);
      expect(page.shownChatHeldUnread(state)).toBe(false);
      expect(see(after)).toEqual({ reasons: ["main:seen"], unread: false });
    });

    it("is held again when marked again after being opened", async () => {
      const state = showing(heldBy());
      const { page, see } = await reloadedPage(state);
      page.holdMarkedUnread({ type: "select", id: "bot" } as Action, state);
      page.holdMarkedUnread({ type: "markUnread", botId: "bot" } as Action, state);
      expect(see(heldBy()).reasons).toEqual([]);
      page.holdMarkedUnread({ type: "select", id: "bot" } as Action, state);
    });
  });
});

describe("a conversation a reloaded page put back on screen unread", () => {
  const reloaded = async () => { vi.resetModules(); return import("./read-visible"); };
  const tasks = [{ threadId: "side", unread: true, updatedAt: 10 }, { threadId: "main", unread: true, updatedAt: 20 }];
  const showing = (threadId: string) => ({ selectedId: "bot", activeView: "chat", forkPanel: null, groups: [],
    bots: [{ id: "bot", threadId, mainThreadId: "main", tasks }] }) as unknown as AppState;

  it("stays held when the page itself moves to the bot's main thread at launch", async () => {
    const page = await reloaded();
    page.holdRestoredUnread(showing("side"));
    page.launchNavigation(() => page.holdMarkedUnread({ type: "switchTask", botId: "bot", threadId: "main" }, showing("side")));
    expect(page.shownChatHeldUnread(showing("main"))).toBe(true);
    const read: string[] = [];
    page.markVisibleBotThreadsRead(showing("main"), { id: "bot", unread: true, tasks } as unknown as BotAnnouncement, true, (_path, threadId) => read.push(threadId));
    expect(read).toEqual([]);
    page.holdMarkedUnread({ type: "switchTask", botId: "bot", threadId: "main" }, showing("main"));
    expect(page.shownChatHeldUnread(showing("main")), "the person opening it ends the hold").toBe(false);
  });

  it("still holds the restored conversation when the launch move fails and the page shows it again", async () => {
    const page = await reloaded();
    page.holdRestoredUnread(showing("side"));
    page.launchNavigation(() => page.holdMarkedUnread({ type: "switchTask", botId: "bot", threadId: "main" }, showing("side")));
    expect(page.shownChatHeldUnread(showing("side"))).toBe(true);
    const read: string[] = [];
    page.markVisibleBotThreadsRead(showing("side"), { id: "bot", unread: true, tasks } as unknown as BotAnnouncement, true, (_path, threadId) => read.push(threadId));
    expect(read).toEqual([]);
  });

  it("tags only the page's own launch switch, which the server then leaves unseen", async () => {
    const page = await reloaded();
    const move = { type: "switchTask", botId: "bot", threadId: "main" } as const;
    let tagged: unknown;
    page.launchNavigation(() => { tagged = page.launchTagged(move); });
    expect(tagged).toEqual({ ...move, auto: true });
    expect(page.launchTagged(move)).toBe(move);
    expect(page.launchTagged({ type: "select", id: "bot" } as never)).toEqual({ type: "select", id: "bot" });
  });

  it("makes no launch move in a chat's own window, whose chat is the one on its address", async () => {
    vi.stubGlobal("window", { location: { search: "?thread=side&bot=bot&popout=1" } });
    try {
      const page = await reloaded();
      let moved = false;
      page.launchNavigation(() => { moved = true; });
      expect(moved).toBe(false);
      const move = { type: "switchTask", botId: "bot", threadId: "main" };
      expect(page.launchTagged(move as never)).toBe(move);
    } finally { vi.unstubAllGlobals(); }
  });

  it("in a chat's own window a select opens nothing but its chat, so a thread left unseen keeps its mark", async () => {
    const marked = (selectedId: string, threadId: string) => ({ selectedId, activeView: "chat", forkPanel: null, groups: [],
      bots: [{ id: "bot", threadId, tasks: [{ threadId: "main", heldUnread: "marked" }, { threadId: "side", heldUnread: "marked" }] }] }) as unknown as AppState;
    // The main window: selecting the bot opens the thread it shows, and the person's mark on it ends.
    const main = await reloaded();
    main.holdMarkedUnread({ type: "select", id: "bot" }, marked("other", "main"));
    expect(main.shownChatHeldUnread(marked("bot", "main"))).toBe(false);
    vi.stubGlobal("window", { location: { search: "?thread=side&bot=bot&popout=1" } });
    try {
      const own = await reloaded();
      expect(own.openedBySelect("main")).toBeUndefined();
      expect(own.openedBySelect("side")).toBe("side");
      own.holdMarkedUnread({ type: "select", id: "bot" }, marked("other", "main"));
      expect(own.shownChatHeldUnread(marked("bot", "main"))).toBe(true);
      // The chat on the window's address, selected as the bot shows it, is opened as anywhere.
      own.holdMarkedUnread({ type: "select", id: "bot" }, marked("other", "side"));
      expect(own.shownChatHeldUnread(marked("bot", "side"))).toBe(false);
      // Once the window shows its chat, a conversation opened there is opened as anywhere: a bot chosen in the palette
      // on its held thread, for instance.
      (await import("@/lib/chat-popout")).ownChatWaitEnded();
      expect(own.openedBySelect("main")).toBe("main");
      own.holdMarkedUnread({ type: "select", id: "bot" }, marked("other", "main"));
      expect(own.shownChatHeldUnread(marked("bot", "main"))).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps a bot announced without its conversations unread when a thread beside it is read", async () => {
    const page = await reloaded();
    const state = { selectedId: "bot", activeView: "chat", groups: [], forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork" },
      bots: [{ id: "bot", threadId: "main", unread: true }] } as unknown as AppState;
    page.holdRestoredUnread(state);
    const bot = { id: "bot", unread: true } as unknown as BotAnnouncement;
    page.markVisibleBotThreadsRead(state, bot, true, () => {});
    expect(bot.unread).toBe(true);
  });

  it("keeps a room announced without its threads unread when a thread beside it is read", async () => {
    const page = await reloaded();
    const state = { selectedId: "room", activeView: "chat", bots: [], config: {}, forkPanel: { kind: "group", ownerId: "room", threadId: "fork" },
      groups: [{ id: "room", threadId: "main", unread: true }] } as unknown as AppState;
    page.holdRestoredUnread(state);
    const group = { id: "room", unread: true } as Partial<Group> & { id: string };
    page.markVisibleGroupThreadsRead(state, group, true, () => {});
    expect(group.unread).toBe(true);
  });
});

it("keeps both chats and side threads unread behind the Finder", () => {
  const post = vi.fn();
  for (const kind of ["group", "bot"] as const) {
    const state = {
      selectedId: "one", activeView: "chat", skillsFinder: {},
      bots: [{ id: "one", threadId: "main" }], groups: [{ id: "one", threadId: "main" }],
      forkPanel: { kind, ownerId: "one", threadId: "fork" },
    } as unknown as AppState;
    const update = { id: "one", unread: true, tasks: [{ threadId: "main", unread: true }, { threadId: "fork", unread: true }] };
    if (kind === "bot") markVisibleBotThreadsRead(state, update as unknown as BotAnnouncement, true, post);
    else markVisibleGroupThreadsRead(state, update as unknown as Group, true, post);
    expect(update.tasks.map(task => task.unread)).toEqual([true, true]);
  }
  expect(post).not.toHaveBeenCalled();
});
