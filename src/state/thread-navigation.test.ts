import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmSend, rememberFailedComposerSend } from "@/lib/drafts";
import { setTeamChats } from "./team-chats";
import { botWindowThread, markedThread, openBotRow, openRoomThread, openTaskRow } from "./thread-navigation";
import type { Message } from "./store";

type Task = { threadId: string; activity?: string; unread?: boolean; busy?: boolean; routineRunId?: string; archivedAt?: number; createdAt?: number; updatedAt?: number };
const chief = (tasks: Task[], threadId = "main", mainThreadId = "main") => ({ id: "cos", threadId, mainThreadId, tasks: [{ threadId: "main", createdAt: 1 }, ...tasks] });
const opened = (bot: ReturnType<typeof chief>, threadsShown: boolean, onScreen = false) => {
  const dispatch = vi.fn();
  openBotRow(dispatch, bot, threadsShown, onScreen);
  return dispatch.mock.calls.map(([action]) => action);
};

afterEach(() => setTeamChats(null));

describe("what a bot's row or tile is marked for", () => {
  it("is what waits on the person first, then an unread reply, then work under way", () => {
    const working = { threadId: "work", busy: true }, unread = { threadId: "reply", unread: true }, waiting = { threadId: "ask", activity: "waiting-on-you" };
    expect(markedThread(chief([working]), false)).toBe("work");
    expect(markedThread(chief([working, unread]), false)).toBe("reply");
    expect(markedThread(chief([working, unread, waiting]), false)).toBe("ask");
  });

  it("is the newest of equals, unless the thread the bot opens to is one of them", () => {
    const older = { threadId: "older", unread: true, updatedAt: 5 }, newer = { threadId: "newer", unread: true, updatedAt: 9 };
    expect(markedThread(chief([older, newer]), false)).toBe("newer");
    expect(markedThread({ ...chief([older, newer]), tasks: [{ threadId: "main", unread: true, createdAt: 1 }, older, newer] }, false)).toBe("main");
  });

  it("is never a routine's run, nor an archived thread unless it waits on the person, as the row's own dot reads them", () => {
    expect(markedThread(chief([{ threadId: "run", busy: true, routineRunId: "r" }]), false)).toBeNull();
    expect(markedThread(chief([{ threadId: "put-away", unread: true, archivedAt: 1 }]), false)).toBeNull();
    expect(markedThread(chief([{ threadId: "put-away", activity: "waiting-on-you", archivedAt: 0 }]), false)).toBe("put-away");
  });

  it("is nothing on a quiet bot", () => {
    expect(markedThread(chief([{ threadId: "quiet" }]), false)).toBeNull();
    expect(markedThread({ id: "x", threadId: "t" } as unknown as ReturnType<typeof chief>, false)).toBeNull();
  });
});

describe("a click on a bot's row or tile", () => {
  const work = { threadId: "work", unread: true };

  it("opens the blank chat whose message still waits to be sent, and the bot as ever once that is on screen or sent", () => {
    rememberFailedComposerSend("bot:cos:new-chat-cos", { sendId: "waiting", text: "Hi", requestText: "Hi", threadId: "new-chat-cos" });
    expect(opened(chief([work]), false)).toEqual([{ type: "newTask", botId: "cos" }]);
    expect(opened(chief([]), false, true)).toEqual([{ type: "select", id: "cos" }]);
    confirmSend("waiting");
    expect(opened(chief([]), false)).toEqual([{ type: "select", id: "cos" }]);
  });

  it("focuses the open handoff quoted by the waiting preview", () => {
    const signIn = { url: "", site: "GitHub", place: "browser", instruction: "Sign in to GitHub." } as const;
    const messages: Message[] = [
      { id: "open-handoff", at: 1, role: "bot", kind: "signin", signIn },
      { id: "completed-handoff", at: 2, role: "bot", kind: "signin", signIn: { ...signIn, done: true } },
      { id: "later", at: 3, role: "bot", kind: "text", text: "I checked the other reports." },
    ];
    const bot = { ...chief([]), tasks: [{ threadId: "main", activity: "waiting-on-you" }], messages };
    expect(opened(bot, false)).toEqual([
      { type: "select", id: "cos" },
      { type: "focusMessage", threadId: "main", messageId: "open-handoff" },
    ]);
  });

  const question: Message = { id: "question", at: 1, role: "bot", kind: "options", card: { title: "Which report?", subtitle: "", options: ["Weekly"], requestId: "request" } };
  const waiting = { ...chief([]), tasks: [{ threadId: "main", activity: "waiting-on-you" }] };

  it("focuses the generic wait on the visible branch", () => {
    const bot = { ...waiting, activeLeafId: "question", messages: [question, { ...question, id: "other-branch", at: 2 }] };
    expect(opened(bot, false, true)).toEqual([
      { type: "select", id: "cos" },
      { type: "focusMessage", threadId: "main", messageId: "question" },
    ]);
  });

  it("reloads the thread instead of focusing another branch's wait when the page lacks the selected branch", () => {
    const bot = { ...waiting, hasMore: true, activeLeafId: "branch-question", messages: [{ ...question, id: "other-branch", at: 2 }] };
    expect(opened(bot, false, true)).toEqual([
      { type: "select", id: "cos" },
      { type: "switchTask", botId: "cos", threadId: "main", focusWait: true },
    ]);
  });

  it("does not jump to an answered question or one the person wrote past", () => {
    const answered: Message = { ...question, id: "answered", card: { ...question.card!, answered: "Weekly" } };
    const reply: Message = { id: "reply", at: 3, role: "user", kind: "text", text: "Send me the weekly report." };
    const bot = { ...waiting, messages: [question, answered, reply] };
    expect(opened(bot, false)).toEqual([{ type: "select", id: "cos" }]);
  });

  it("skips a question the person wrote past while the task is busy, but keeps its approval", () => {
    const approval: Message = { ...question, id: "approval", card: { ...question.card!, requestId: "approve", tool: "Bash" } };
    const reply: Message = { id: "reply", at: 3, role: "user", kind: "text", text: "Send me the weekly report." };
    const busy = { ...waiting, tasks: [{ threadId: "main", activity: "waiting-on-you", busy: true }] };
    const passed = { ...busy, messages: [{ ...question, at: 2 }, reply] };
    const approving = { ...busy, messages: [approval, { ...question, at: 2 }, reply] };
    expect(opened(passed, false)).toEqual([{ type: "select", id: "cos" }]);
    expect(opened(approving, false)).toEqual([
      { type: "select", id: "cos" },
      { type: "focusMessage", threadId: "main", messageId: "approval" },
    ]);
  });

  it("lands on the thread the dot is about, by the switch alone so the thread left behind stays unread", () => {
    expect(opened(chief([work]), false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "work" }]);
  });

  it("selects first while threads are shown, as every thread opener does there", () => {
    expect(opened(chief([work]), true)).toEqual([{ type: "select", id: "cos", keepPanel: true }, { type: "switchTask", botId: "cos", threadId: "work" }]);
  });

  it("lands on a thread a teammate's work is running in, and a second click comes back to the main chat", () => {
    const running = { threadId: "work", busy: true };
    expect(opened(chief([running]), false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "work" }]);
    expect(opened(chief([running], "work"), false, true)).toEqual([{ type: "switchTask", botId: "cos", threadId: "main" }]);
  });

  it("opens the bot as ever when nothing is marked, or when the main chat itself is what is marked", () => {
    expect(opened(chief([{ threadId: "quiet" }]), false)).toEqual([{ type: "select", id: "cos" }]);
    expect(opened({ ...chief([work]), tasks: [{ threadId: "main", unread: true, createdAt: 1 }, { threadId: "work" }] }, false)).toEqual([{ type: "select", id: "cos" }]);
  });

  it("leaves a team's Cloud alone: there a bot's row is the person's own conversation", () => {
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    const bot = { ...chief([work]), tasks: [{ threadId: "mine", private: true, createdAt: 3 }, work] };
    expect(opened(bot as ReturnType<typeof chief>, false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "mine" }]);
  });
});

describe("the conversation a bot's menu opens in a window of its own", () => {
  const work = { threadId: "work", unread: true };
  const away = chief([], "work", "main");

  it("is the one the bot's row opens: its main chat in Simple mode while the bot is on another thread, the thread it is on with threads shown", () => {
    expect(botWindowThread(away, false, false)).toBe("main");
    expect(botWindowThread(away, true, false)).toBe("work");
    expect(opened(away, false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "main" }]);
    // A mark on another conversation sends the row, and the window, there instead.
    expect(botWindowThread(chief([work], "work", "main"), false, false)).toBe("work");
    expect(opened(chief([work], "work", "main"), false)).toEqual([{ type: "select", id: "cos" }, { type: "switchTask", botId: "cos", threadId: "work" }]);
  });

  it("is the conversation a switch of the bot is still going to, whichever other the row would open", () => {
    expect(botWindowThread({ ...away, switchingTo: "side" }, false, false)).toBe("side");
    expect(botWindowThread({ ...chief([work], "work", "main"), switchingTo: "side" }, false, false)).toBe("side");
  });

  it("on a team is the conversation the bot is on, the row there being the person's own chat", () => {
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    expect(botWindowThread(chief([work], "work", "main"), false, false)).toBe("work");
    expect(botWindowThread({ ...chief([work], "work", "main"), switchingTo: "side" }, false, false)).toBe("side");
  });
});

describe("a click on a thread's row in the sidebar", () => {
  const rowOpened = (bot: Parameters<typeof openTaskRow>[1], threadId: string) => {
    const dispatch = vi.fn();
    openTaskRow(dispatch, bot, threadId);
    return dispatch.mock.calls.map(([action]) => action);
  };
  const question: Message = { id: "question", at: 1, role: "bot", kind: "options", card: { title: "Which report?", subtitle: "", options: ["Weekly"], requestId: "request" } };
  const waitingMain = { ...chief([]), tasks: [{ threadId: "main", activity: "waiting-on-you" }] };

  it("switches to another thread waiting on the person and focuses its card", () => {
    expect(rowOpened(chief([{ threadId: "work", activity: "waiting-on-you" }]), "work")).toEqual([
      { type: "switchTask", botId: "cos", threadId: "work", focusWait: true },
    ]);
  });

  it("focuses the card when the waiting thread is already open", () => {
    expect(rowOpened({ ...waitingMain, messages: [question] }, "main")).toEqual([
      { type: "select", id: "cos" },
      { type: "focusMessage", threadId: "main", messageId: "question" },
    ]);
  });

  it("reloads the open waiting thread when its card is not on the loaded page", () => {
    expect(rowOpened({ ...waitingMain, messages: [], hasMore: true }, "main")).toEqual([
      { type: "select", id: "cos" },
      { type: "switchTask", botId: "cos", threadId: "main", focusWait: true },
    ]);
  });

  it("opens a thread that is not waiting as ever", () => {
    expect(rowOpened(chief([{ threadId: "work", unread: true }]), "work")).toEqual([{ type: "switchTask", botId: "cos", threadId: "work" }]);
    expect(rowOpened(chief([]), "main")).toEqual([{ type: "select", id: "cos" }]);
  });
});

describe("a hand-off's chip for work in a room", () => {
  const room = { id: "room", threadId: "room-now", tasks: [{ threadId: "room-now" }, { threadId: "room-older" }] };
  const clicked = (comm: { groupId: string; threadId?: string }) => {
    const dispatch = vi.fn();
    openRoomThread(dispatch, comm, [room]);
    return dispatch.mock.calls.map(([action]) => action);
  };

  it("lands on the thread it names, not whichever the room is on", () => {
    expect(clicked({ groupId: "room", threadId: "room-older" })).toEqual([{ type: "select", id: "room" }, { type: "switchGroupTask", groupId: "room", threadId: "room-older" }]);
  });

  it("opens the room when it names no thread, or one the room no longer has", () => {
    expect(clicked({ groupId: "room" })).toEqual([{ type: "select", id: "room" }]);
    expect(clicked({ groupId: "room", threadId: "deleted" })).toEqual([{ type: "select", id: "room" }]);
  });
});
