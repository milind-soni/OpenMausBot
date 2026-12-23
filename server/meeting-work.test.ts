import { describe, expect, it, vi } from "vitest";

import { dispatchMeetingWork, meetingWorkDone, workSendId, type MeetingWorkDeps } from "./meeting-work.ts";
import type { MeetingItem, MeetingRecord } from "./room-meetings.ts";
import type { Message } from "./store.ts";

function meeting(items: Array<Partial<MeetingItem>>): MeetingRecord {
  return {
    id: "meeting-1", groupId: "room-1", threadId: "thread-meeting", title: "Meeting · 18 Dec", startKey: "k", starter: { actor: "owner", client: "window-aaaaaaaa" },
    startedAt: 0, lastBeatAt: 0, state: "ended", endedAt: 60_000, spokenLines: 5, wrote: {},
    items: items.map((item, at) => ({ n: at + 1, botId: "theo", title: `Work ${at + 1}`, details: "", at: 0, state: "saved", ...item })),
  };
}

function setup(record: MeetingRecord, refused: Record<string, string> = {}) {
  const tasks: Array<{ threadId: string; botId: string; title: string; creationKey: string }> = [];
  const lines = new Map<string, Message[]>();
  const deps: MeetingWorkDeps = {
    meetings: { updateItem: (_id, n, patch) => { const item = record.items.find((one) => one.n === n)!; Object.assign(item, patch); return item; } },
    thread: (botId, title, creationKey) => {
      const found = tasks.find((task) => task.creationKey === creationKey);
      if (found) return found;
      const task = { threadId: `thread-${tasks.length + 1}`, botId, title, creationKey };
      tasks.push(task);
      return task;
    },
    messagesFor: (threadId) => lines.get(threadId) ?? [],
    refusal: (_groupId, botId) => refused[botId] ?? null,
    opened: vi.fn(),
    start: vi.fn(({ threadId, sendId, text }) => { lines.set(threadId, [{ id: "m1", at: 1, role: "user", kind: "text", text, sendId } as Message]); }),
  };
  return { deps, tasks, lines };
}

describe("work a meeting took", () => {
  it("cannot submit an alternative to a fixed question even if it was saved before a restart", () => {
    const blocker = { botId: "theo", question: "Which?", choices: ["Blue", "Green"], source: { threadId: "src", messageId: "ask", requestId: "req", fixedOptions: true as const } };
    const record = meeting([{ blocker, details: "Other" }]);
    const { deps } = setup(record);
    deps.stillOpen = () => true;
    deps.answerQuestion = vi.fn(async () => ({ ok: true }));
    dispatchMeetingWork(deps, record, { kind: "loopback", scopes: [] });
    expect(deps.answerQuestion).not.toHaveBeenCalled();
    expect(record.items[0]?.state).toBe("refused");
  });

  it("delivers a different plan with its original options and the person's own instructions in one message", () => {
    const blocker = { botId: "theo", question: "Which first?", choices: ["Blue", "Green"], source: { threadId: "src", messageId: "widget", revision: 1 } };
    const details = "Neither. Just explain each.\nPlease put the details in writing.";
    const record = meeting([{ blocker, details }]);
    const { deps, tasks, lines } = setup(record);
    deps.stillOpen = () => true;
    dispatchMeetingWork(deps, record);
    const brief = lines.get("src")![0]!.text!;
    expect(brief).toContain(details);
    expect(brief).toContain("Blue");
    expect(brief).toContain("Green");
    expect(brief).not.toContain("I chose");
    expect(deps.start).toHaveBeenCalledOnce();
    expect(tasks).toEqual([]);
  });

  it("records a withdrawn widget in its chat without starting a turn, including after a restart", () => {
    const blocker = { botId: "theo", question: "Which first?", choices: ["Blue", "Green"], source: { threadId: "src", messageId: "widget", revision: 1 }, withdrawn: true as const };
    const details = "We aren't doing this anymore.";
    const record = meeting([{ blocker, details }]);
    const { deps, tasks, lines } = setup(record);
    deps.stillOpen = () => true;
    deps.recordWithdrawal = vi.fn(({ threadId, sendId, text }) => {
      lines.set(threadId, [{ id: "note", role: "user", at: 3, kind: "text", text, sendId }]);
    });
    dispatchMeetingWork(deps, record);
    expect(record.items[0]).toMatchObject({ threadId: "src", state: "sent" });
    expect(lines.get("src")?.[0]?.text).toContain(details);
    record.items[0]!.state = "thread_made";
    dispatchMeetingWork(deps, record);
    expect(record.items[0]!.state).toBe("sent");
    expect(deps.recordWithdrawal).toHaveBeenCalledOnce();
    expect(deps.start).not.toHaveBeenCalled();
    expect(tasks).toEqual([]);
  });

  it("delivers only the final answer to an open question once and never creates a duplicate task", async () => {
    const blocker = { botId: "theo", question: "Which repo?", choices: ["Stars", "Growth"], source: { threadId: "src", messageId: "msg", requestId: "req" } };
    const record = meeting([{ blocker, details: "Growth" }]);
    const { deps, tasks } = setup(record);
    const auth = { kind: "loopback", scopes: [] } as const;
    deps.stillOpen = () => true;
    deps.answerQuestion = vi.fn(async () => ({ ok: true }));
    dispatchMeetingWork(deps, record, auth);
    expect(record.items[0]!.state).toBe("answering");
    dispatchMeetingWork(deps, record, auth);
    await vi.waitFor(() => expect(record.items[0]).toMatchObject({ state: "sent", threadId: "src" }));
    dispatchMeetingWork(deps, record, auth);
    expect(deps.answerQuestion).toHaveBeenCalledExactlyOnceWith({ auth, threadId: "src", requestId: "req", message: "Growth", behavior: "answer" });
    expect(tasks).toEqual([]);
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("reports a rejected start in the original chat instead of leaving the choice marked as delivered", async () => {
    const blocker = { botId: "theo", question: "Which repo?", choices: ["Stars", "Growth"], source: { threadId: "src", messageId: "msg", revision: 1 } };
    const record = meeting([{ blocker, details: "Growth" }]);
    const { deps } = setup(record);
    deps.stillOpen = () => true;
    deps.start = async () => { throw new Error("Already working"); };
    deps.refresh = vi.fn();
    dispatchMeetingWork(deps, record);
    await vi.waitFor(() => expect(record.items[0]).toMatchObject({ state: "refused", reason: "Already working" }));
    expect(deps.refresh).toHaveBeenCalledOnce();
  });

  it("leaves changed source questions and questions without a current decision maker alone", () => {
    const question = { botId: "theo", question: "Which repo?", choices: ["Stars", "Growth"] };
    const record = meeting([{ blocker: { ...question, source: { threadId: "src", messageId: "widget", revision: 1 } } },
      { blocker: { ...question, source: { threadId: "src2", messageId: "card", requestId: "req" } } }]);
    const { deps, tasks } = setup(record);
    deps.stillOpen = (_meeting, q) => Boolean(q.source.requestId);
    deps.answerQuestion = vi.fn(async () => ({ ok: true }));
    dispatchMeetingWork(deps, record);
    expect(record.items.map(i => i.state)).toEqual(["refused", "refused"]);
    expect(tasks).toEqual([]);
    expect(deps.answerQuestion).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("says where to answer when a call ended by itself, before a saved answer could be sent", () => {
    const blocker = { botId: "theo", question: "Which repo?", choices: ["Stars", "Growth"], source: { threadId: "src", messageId: "msg", requestId: "req" } };
    const record = meeting([{ blocker, details: "Growth" }]);
    const { deps } = setup(record);
    deps.stillOpen = () => true;
    deps.answerQuestion = vi.fn(async () => ({ ok: true }));
    dispatchMeetingWork(deps, record);
    expect(deps.answerQuestion).not.toHaveBeenCalled();
    expect(record.items[0]).toMatchObject({ state: "refused", reason: "The call ended before this answer was sent. Answer it in the bot’s chat." });
  });

  it("makes one thread per piece and starts it for the bot that took it", () => {
    const record = meeting([{ botId: "theo", title: "Fix the footer", details: "Safari only" }, { botId: "maya", title: "Draft the email" }]);
    const { deps, tasks } = setup(record);
    dispatchMeetingWork(deps, record);
    expect(tasks.map((task) => [task.botId, task.title, task.creationKey])).toEqual([["theo", "Fix the footer", "meeting-1:1"], ["maya", "Draft the email", "meeting-1:2"]]);
    expect(deps.start).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thread-1", botId: "theo", sendId: workSendId(record, record.items[0]!) }));
    expect(vi.mocked(deps.start).mock.calls[0]![0].text).toContain("Safari only");
    expect(record.items.map((item) => item.state)).toEqual(["sent", "sent"]);
    expect(meetingWorkDone(record)).toBe(true);
  });

  it("skips dropped work and refuses work for a bot that can no longer take it", () => {
    const record = meeting([{ state: "dropped" }, { botId: "gone" }]);
    const { deps, tasks } = setup(record, { gone: "Gone is archived." });
    dispatchMeetingWork(deps, record);
    expect(tasks).toHaveLength(0);
    expect(record.items[1]).toMatchObject({ state: "refused", reason: "Gone is archived." });
  });

  it("never sends again after a restart: a sent line with an answer is sent, one without is interrupted", () => {
    const record = meeting([{ title: "Answered" }, { title: "Half done" }]);
    const { deps, lines } = setup(record);
    record.items[0]!.state = "thread_made"; record.items[0]!.threadId = "thread-a";
    record.items[1]!.state = "thread_made"; record.items[1]!.threadId = "thread-b";
    lines.set("thread-a", [{ id: "1", at: 1, role: "user", kind: "text", text: "brief", sendId: workSendId(record, record.items[0]!) } as Message, { id: "2", at: 2, role: "bot", kind: "text", text: "On it." } as Message]);
    lines.set("thread-b", [{ id: "3", at: 1, role: "user", kind: "text", text: "brief", sendId: workSendId(record, record.items[1]!) } as Message]);
    dispatchMeetingWork(deps, record);
    expect(deps.start).not.toHaveBeenCalled();
    expect(record.items.map((item) => item.state)).toEqual(["sent", "interrupted"]);
  });

  it("finds the thread it already made instead of making another", () => {
    const record = meeting([{}]);
    const { deps, tasks } = setup(record);
    tasks.push({ threadId: "thread-old", botId: "theo", title: "Work 1", creationKey: "meeting-1:1" });
    dispatchMeetingWork(deps, record);
    expect(tasks).toHaveLength(1);
    expect(record.items[0]).toMatchObject({ state: "sent", threadId: "thread-old" });
  });

  it("records why a start failed", () => {
    const record = meeting([{}]);
    const { deps } = setup(record);
    vi.mocked(deps.start).mockImplementation(() => { throw new Error("Theo reached its usage cap."); });
    dispatchMeetingWork(deps, record);
    expect(record.items[0]).toMatchObject({ state: "refused", reason: "Theo reached its usage cap.", threadId: "thread-1" });
  });

  it("gives each piece a send id the room's dedup accepts", () => {
    const record = meeting([{}]);
    expect(workSendId(record, record.items[0]!)).toMatch(/^[\w-]{16,80}$/);
    expect(workSendId(record, record.items[0]!)).toBe(workSendId(record, record.items[0]!));
  });
});
