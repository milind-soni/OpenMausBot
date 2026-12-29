import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createRoomMeetings, MEETING_LIMITS, MEETING_LOST_MS, type MeetingRecord } from "./room-meetings.ts";

const starter = { actor: "owner", client: "window-aaaaaaaa" };

/** `removes`: a meeting's unused thread can be removed, as on a real server. */
function setup(dataDir = mkdtempSync(join(tmpdir(), "room-meetings-")), removes = false) {
  let clock = 1_000_000;
  let threads = 0;
  const calls: string[] = [], removed: string[] = [];
  const ended = vi.fn((meeting: MeetingRecord, _auth?: unknown) => { calls.push(`ended:${meeting.state}`); });
  const thread = vi.fn((_groupId: string, _title: string, key: string): { threadId: string } | null => ({ threadId: `thread-${key}-${++threads}` }));
  const meetings = createRoomMeetings({
    dataDir,
    now: () => clock,
    thread,
    stopThread: (_groupId, threadId, meetingId) => { calls.push(`stop:${threadId}:${meetingId}`); },
    ended,
    ...(removes ? { removeThread: (meeting) => { removed.push(meeting.threadId); return true; } } : {}),
  });
  return { meetings, dataDir, calls, removed, ended, thread, tick: (ms: number) => { clock += ms; } };
}

function started(meetings: ReturnType<typeof setup>["meetings"], key = "start-key-1", who = starter) {
  const result = meetings.start({ groupId: "room-1", title: "Meeting · 18 Dec", startKey: key, starter: who });
  if ("status" in result) throw new Error(result.error);
  return result;
}

describe("room meetings", () => {
  it("keeps the current question over a restart and never submits a provider answer twice", () => {
    const { meetings, dataDir } = setup();
    const { meeting } = started(meetings);
    const entry = { botId: "r", question: "Which color?", choices: ["Red", "Blue"], presented: true as const, source: { threadId: "private", messageId: "q", requestId: "live" } };
    meetings.saveBlockers(meeting, { token: "a", active: 1, entries: [{ ...entry, answer: "Blue" }, { ...entry, botId: "t" }] });
    const resumed = setup(dataDir);
    resumed.meetings.restore();
    expect(resumed.meetings.get(meeting.id)?.blockers).toEqual(meeting.blockers);
    const ended = resumed.meetings.end(meeting.id, "hung_up")!;
    expect(ended.items).toHaveLength(1);
    expect(ended.items[0]).toMatchObject({ details: "Blue", botId: "r", state: "saved" });
    resumed.meetings.markWrote(meeting.id, { ended: true, card: "c", recap: "skipped" });
    resumed.meetings.updateItem(meeting.id, 1, { state: "answering", threadId: "private" });
    const recovered = setup(dataDir);
    recovered.meetings.restore();
    expect(recovered.meetings.get(meeting.id)?.items[0]?.state).toBe("interrupted");
    expect(recovered.ended).toHaveBeenCalledOnce();
  });

  it("remembers what was heard and left open in a room's ended meetings until it is answered", () => {
    const { meetings } = setup();
    const entry = (messageId: string, more: object) => ({ botId: "r", question: messageId + "?", choices: [], source: { threadId: "t", messageId }, ...more });
    const hold = (key: string, ...entries: ReturnType<typeof entry>[]) => {
      const { meeting } = started(meetings, key);
      meetings.saveBlockers(meeting, { token: key, active: null, entries });
      return meeting;
    };
    const first = hold("one", entry("parked", { presented: true, answer: null }), entry("cut off", { presented: true }),
      entry("unheard", { answer: null }), entry("gone", { presented: true, answer: null, unavailable: true }));
    expect(meetings.leftOpen("room-1")).toEqual([]);
    meetings.end(first.id, "hung_up");
    expect(meetings.leftOpen("room-1").map(one => one.source.messageId)).toEqual(["parked", "cut off"]);
    expect(meetings.leftOpen("room-2")).toEqual([]);
    const second = hold("two", entry("parked", { presented: true, answer: "Friday" }), entry("cut off", { presented: true, answer: null, carried: true }));
    meetings.end(second.id, "hung_up");
    expect(meetings.leftOpen("room-1").map(one => one.source.messageId)).toEqual(["cut off"]);
  });

  it("forgets an open meeting nobody spoke in once its thread is gone, and ends any other the usual way", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "room-meetings-"));
    const removeThread = vi.fn(() => true), changed = vi.fn(), ended = vi.fn();
    const meetings = createRoomMeetings({ dataDir, thread: (_group, _title, key) => ({ threadId: key }), stopThread: vi.fn(), ended, changed, removeThread });
    const silent = started(meetings).meeting;
    expect(meetings.discard(silent.id)).toBe(true);
    expect(removeThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "start-key-1" }));
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ state: "ended" }));
    expect([meetings.get(silent.id), meetings.openInRoom("room-1")]).toEqual([undefined, undefined]);
    expect(JSON.parse(readFileSync(join(dataDir, "room-meetings.json"), "utf8")).meetings).toEqual([]);

    const spoken = started(meetings, "spoken").meeting;
    meetings.countLine(spoken.id);
    const worked = started(meetings, "worked").meeting;
    expect(meetings.discard(spoken.id), "already ended").toBe(false);
    meetings.take(worked.threadId, "theo", { title: "Fix it", details: "" });
    expect(meetings.discard(worked.id)).toBe(false);
    removeThread.mockReturnValueOnce(false);
    const kept = started(meetings, "kept").meeting;
    expect(meetings.discard(kept.id)).toBe(false);
    expect(meetings.get(kept.id)?.state).toBe("open");
    expect(ended).toHaveBeenCalledTimes(2);
  });

  it("forgets a meeting that was never used when its app goes away, or starts another, and keeps a used one", () => {
    const { meetings, ended, removed, tick } = setup(undefined, true);
    const quit = started(meetings, "quit").meeting;
    tick(MEETING_LOST_MS + 1);
    meetings.sweep();
    expect(meetings.get(quit.id)).toBeUndefined();
    const again = started(meetings, "before-restart").meeting;
    const next = started(meetings, "after-restart").meeting;
    expect(meetings.get(again.id)).toBeUndefined();
    expect(removed).toEqual([quit.threadId, again.threadId]);
    expect(ended).not.toHaveBeenCalled();

    meetings.saveBlockers(next, { token: "a", active: 0, entries: [{ botId: "r", question: "Which color?", choices: ["Red", "Blue"], presented: true, source: { threadId: "private", messageId: "q", requestId: "live" } }] });
    tick(MEETING_LOST_MS + 1);
    meetings.sweep();
    expect(meetings.get(next.id), "a question was heard in it").toMatchObject({ state: "ended", endReason: "lost" });
    const spoken = started(meetings, "spoken").meeting;
    meetings.countLine(spoken.id);
    tick(MEETING_LOST_MS + 1);
    meetings.sweep();
    expect(meetings.get(spoken.id)).toMatchObject({ state: "ended", endReason: "lost" });
    expect(removed).toHaveLength(2);
  });

  it("starts once per send and makes its own thread", () => {
    const { meetings } = setup();
    const first = started(meetings);
    const again = started(meetings);
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.meeting.id).toBe(first.meeting.id);
    expect(first.meeting.threadId).toMatch(/^thread-start-key-1-/);
  });

  it("does not hand a meeting to another window that repeats its start", () => {
    const { meetings } = setup();
    started(meetings);
    expect(meetings.start({ groupId: "room-1", title: "Again", startKey: "start-key-1", starter: { ...starter, client: "window-bbbbbbbb" } })).toMatchObject({ code: "meeting_elsewhere" });
    expect(started(meetings).created).toBe(false);
  });

  it("finishes an ended meeting that failed at the next sweep, for the person who ended it, and only once", () => {
    const { meetings, ended } = setup();
    const { meeting } = started(meetings);
    const auth = { kind: "owner" } as never;
    ended.mockImplementationOnce(() => { throw new Error("bots.json could not be written"); });
    meetings.end(meeting.id, "hung_up", auth);
    expect(ended).toHaveBeenCalledOnce();
    meetings.sweep();
    expect(ended).toHaveBeenLastCalledWith(meeting, auth);
    meetings.sweep();
    expect(ended).toHaveBeenCalledTimes(2);
  });

  it("refuses a second window while one holds the room, and the same window ends its old meeting", () => {
    const { meetings, ended } = setup();
    const first = started(meetings);
    const elsewhere = meetings.start({ groupId: "room-1", title: "Meeting", startKey: "start-key-2", starter: { actor: "owner", client: "window-bbbbbbbb" } });
    expect("status" in elsewhere && elsewhere.code).toBe("meeting_elsewhere");
    const second = started(meetings, "start-key-3");
    expect(second.meeting.id).not.toBe(first.meeting.id);
    expect(meetings.get(first.meeting.id)?.state).toBe("ended");
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("ends a replaced meeting for the person replacing it, and only once the new one can start", () => {
    const { meetings, ended, thread } = setup();
    const { meeting } = started(meetings);
    const auth = { kind: "loopback", scopes: [] } as const;
    const next = { groupId: "room-1", startKey: "start-key-2", starter, auth };
    expect(meetings.start({ ...next, title: "  " })).toMatchObject({ status: 400 });
    thread.mockReturnValueOnce(null);
    expect(meetings.start({ ...next, title: "Meeting" })).toMatchObject({ code: "no_thread" });
    expect(meetings.get(meeting.id)?.state).toBe("open");
    expect(ended).not.toHaveBeenCalled();
    expect("status" in meetings.start({ ...next, title: "Meeting" })).toBe(false);
    expect(ended).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: meeting.id }), auth);
  });

  it("takes spoken lines from the person who started it, from any of their windows, in its thread only", () => {
    const { meetings } = setup();
    const { meeting } = started(meetings);
    expect("status" in meetings.admitLine("room-1", meeting.threadId, meeting.id, "owner")).toBe(false);
    expect(meetings.admitLine("room-1", meeting.threadId, meeting.id, "someone-else")).toMatchObject({ code: "not_your_meeting" });
    expect(meetings.admitLine("room-1", "thread-other", meeting.id, "owner")).toMatchObject({ code: "meeting_thread" });
    expect(meetings.admitLine("room-2", meeting.threadId, meeting.id, "owner")).toMatchObject({ code: "no_meeting" });
    meetings.end(meeting.id, "hung_up");
    expect(meetings.admitLine("room-1", meeting.threadId, meeting.id, "owner")).toMatchObject({ code: "meeting_over" });
  });

  it("ends in order: stop the thread with the meeting's id, then start the work, once", () => {
    const { meetings, calls, ended } = setup();
    const { meeting } = started(meetings);
    meetings.end(meeting.id, "hung_up");
    meetings.end(meeting.id, "hung_up");
    expect(calls).toEqual([`stop:${meeting.threadId}:${meeting.id}`, "ended:ended"]);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(meetings.get(meeting.id)).toMatchObject({ state: "ended", endReason: "hung_up" });
  });

  it("refuses an unsaved task and takes it exactly once after storage recovers", () => {
    const { meetings, dataDir, ended } = setup();
    const { meeting } = started(meetings);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    renameSync(dataDir, dataDir + "-away");
    writeFileSync(dataDir, "not a folder");
    try {
      expect(meetings.take(meeting.threadId, "lena", { title: "Fix the footer", details: "" })).toMatchObject({ status: 503, code: "save_failed" });
      expect(meeting.items).toEqual([]);
      expect(ended).not.toHaveBeenCalled();
    } finally {
      renameSync(dataDir, dataDir + "-file");
      renameSync(dataDir + "-away", dataDir);
      error.mockRestore();
    }
    const onDisk = () => JSON.parse(readFileSync(join(dataDir, "room-meetings.json"), "utf8")).meetings[0];
    expect(onDisk()).toMatchObject({ state: "open", items: [] });
    expect(meetings.take(meeting.threadId, "lena", { title: "Fix the footer", details: "" })).toMatchObject({ item: { n: 1 } });
    expect(onDisk().items).toEqual([expect.objectContaining({ n: 1, title: "Fix the footer" })]);
  });

  it("goes on when a save fails: work is taken once, the end still starts it, and a later sweep writes the file", () => {
    const { meetings, dataDir, ended } = setup();
    const { meeting } = started(meetings);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(meetings.take(meeting.threadId, "lena", { title: "Fix the footer", details: "" })).toMatchObject({ item: { n: 1 } });
    renameSync(dataDir, dataDir + "-away");
    writeFileSync(dataDir, "not a folder");
    try {
      meetings.end(meeting.id, "hung_up");
      expect(ended).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ items: [expect.objectContaining({ title: "Fix the footer" })] }), undefined);
      expect(error).toHaveBeenCalled();
    } finally {
      renameSync(dataDir, dataDir + "-file");
      renameSync(dataDir + "-away", dataDir);
      error.mockRestore();
    }
    const onDisk = () => JSON.parse(readFileSync(join(dataDir, "room-meetings.json"), "utf8")).meetings[0];
    expect(onDisk()).toMatchObject({ state: "open", items: [{ title: "Fix the footer" }] });
    meetings.sweep();
    expect(onDisk()).toMatchObject({ state: "ended", items: [{ title: "Fix the footer" }] });
  });

  it("ends a meeting whose app went quiet for 90 seconds, and not before", () => {
    const { meetings, tick } = setup();
    const { meeting } = started(meetings);
    tick(MEETING_LOST_MS - 1);
    meetings.sweep();
    expect(meetings.get(meeting.id)?.state).toBe("open");
    expect("status" in meetings.beat("room-1", meeting.id, starter)).toBe(false);
    tick(MEETING_LOST_MS + 1);
    meetings.sweep();
    expect(meetings.get(meeting.id)).toMatchObject({ state: "ended", endReason: "lost" });
  });

  it("keeps work only while the meeting is open, within its limits, and drops by title", () => {
    const { meetings } = setup();
    const { meeting } = started(meetings);
    for (let n = 0; n < MEETING_LIMITS.perBot; n += 1) expect("status" in meetings.take(meeting.threadId, "lena", { title: `Task ${n}`, details: "" })).toBe(false);
    expect(meetings.take(meeting.threadId, "lena", { title: "One more", details: "" })).toMatchObject({ code: "too_many" });
    expect(meetings.take(meeting.threadId, "kai", { title: "   ", details: "" })).toMatchObject({ code: "bad_title" });
    expect(meetings.drop(meeting.threadId, "lena", "task 2")).toMatchObject({ item: { state: "dropped" } });
    expect(meetings.drop(meeting.threadId, "lena", "nothing like it")).toMatchObject({ code: "no_item" });
    expect("status" in meetings.take(meeting.threadId, "lena", { title: "Room again", details: "x".repeat(900) })).toBe(false);
    expect(meetings.get(meeting.id)!.items.at(-1)!.details).toHaveLength(MEETING_LIMITS.details);
    meetings.end(meeting.id, "hung_up");
    expect(meetings.take(meeting.threadId, "lena", { title: "Late", details: "" })).toMatchObject({ code: "meeting_over" });
  });

  it("after a restart: an open meeting waits for its app again, one caught closing ends, an ended one settles again", () => {
    const { meetings, dataDir } = setup();
    const open = started(meetings, "start-key-open").meeting;
    const file = join(dataDir, "room-meetings.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as { meetings: MeetingRecord[] };
    saved.meetings.push({ ...open, id: "meeting-closing", groupId: "room-2", threadId: "thread-closing", startKey: "k2", state: "closing", endReason: "hung_up" });
    saved.meetings.push({ ...open, id: "meeting-ended", groupId: "room-3", threadId: "thread-ended", startKey: "k3", state: "ended", endedAt: 1 });
    writeFileSync(file, JSON.stringify(saved));
    const after = setup(dataDir);
    after.tick(10 * MEETING_LOST_MS);
    after.meetings.restore();
    expect(after.meetings.get(open.id)?.state).toBe("open");
    expect(after.meetings.get("meeting-closing")).toMatchObject({ state: "ended", endReason: "hung_up" });
    expect(after.calls).toEqual(["stop:thread-closing:meeting-closing", "ended:ended", "ended:ended"]);
    after.meetings.sweep();
    expect(after.meetings.get(open.id)?.state).toBe("open");
  });

  it("counts lines only while open and remembers a meeting thread for good", () => {
    const { meetings } = setup();
    const { meeting } = started(meetings);
    meetings.countLine(meeting.id);
    meetings.end(meeting.id, "hung_up");
    meetings.countLine(meeting.id);
    expect(meetings.get(meeting.id)?.spokenLines).toBe(1);
    expect(meetings.isMeetingThread(meeting.threadId)).toBe(true);
    expect(meetings.openInThread(meeting.threadId)).toBeUndefined();
  });
});
