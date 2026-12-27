import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { api, ApiError, openRoomThreadThen, track } = vi.hoisted(() => ({
  api: vi.fn(),
  track: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); }
  },
  openRoomThreadThen: vi.fn(),
}));
vi.mock("@/state/store", () => ({ api: (path: string, init?: RequestInit) => api(path, init), ApiError }));
vi.mock("@/lib/analytics", () => ({ track: (...args: unknown[]) => track(...args) }));
vi.mock("./room-feed", () => ({ openRoomThreadThen: (...args: unknown[]) => openRoomThreadThen(...args) }));

import { callThread, currentCall, endCall } from "./call";
import { answerMeetingBlocker, endedMeetingThread, meetingHeard, meetingHearing, meetingTitle, openMeeting, spokenReply, startMeeting } from "./meeting";

const store = { dispatch: vi.fn(), state: () => ({ config: null, groups: [] }) as never };
const posts = (action: string) => api.mock.calls.filter(([path]) => String(path).endsWith(`/${action}`));

describe("a room meeting from this window", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { ogb: { speechStop: vi.fn(async () => {}) } });
    api.mockReset();
    api.mockResolvedValue({});
    endCall();
    api.mockClear();
    store.dispatch.mockReset();
    openRoomThreadThen.mockReset();
    track.mockReset();
  });
  afterEach(() => { endCall(); vi.useRealTimers(); });

  it("asks the server, opens the meeting's thread and starts the call there", async () => {
    api.mockResolvedValueOnce({ meeting: { id: "meeting-1", threadId: "thread-m" }, group: { id: "room-1" } });
    await startMeeting({ id: "room-1" }, store);
    const [path, init] = api.mock.calls[0]!;
    expect(path).toBe("/api/groups/room-1/meetings");
    expect(JSON.parse(init.body)).toMatchObject({ sendId: expect.stringMatching(/^meeting-[\w-]{16,}$/), title: expect.stringMatching(/^Meeting · /), client: expect.stringMatching(/^window-/) });
    expect(store.dispatch).toHaveBeenCalledWith({ type: "groupPatched", group: { id: "room-1" } });
    expect(openRoomThreadThen).toHaveBeenCalledWith(store.dispatch, expect.anything(), "room-1", "thread-m", expect.any(Function), expect.any(Function));
    expect([currentCall(), callThread()]).toEqual(["room-1", "thread-m"]);
    expect(openMeeting()).toEqual({ id: "meeting-1", groupId: "room-1", threadId: "thread-m" });
  });

  it("ends a meeting whose thread could not be opened, since its call would show nowhere", async () => {
    api.mockResolvedValueOnce({ meeting: { id: "meeting-1", threadId: "thread-m" } });
    await startMeeting({ id: "room-1" }, store);
    openRoomThreadThen.mock.calls[0]!.at(-1)();
    expect([currentCall(), openMeeting()]).toEqual([null, null]);
    expect(posts("end")).toHaveLength(1);
  });

  it("keeps the meeting alive with a beat and ends it when the call ends for any reason", async () => {
    api.mockResolvedValue({ meeting: { id: "meeting-1", threadId: "thread-m" } });
    await startMeeting({ id: "room-1" }, store);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(posts("beat")).toHaveLength(1);
    api.mockResolvedValueOnce({ meeting: { id: "meeting-1" }, summary: { minutes: 4, bots: 3, items: 2 } });
    endCall("room-1");
    expect(posts("end")).toHaveLength(1);
    expect(openMeeting()).toBeNull();
    expect(endedMeetingThread()).toBe("thread-m");
    await vi.advanceTimersByTimeAsync(0);
    expect(track).toHaveBeenCalledWith("meeting_ended", { botCount: 3, minutes: 4, itemsTaken: 2 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posts("beat")).toHaveLength(1);
  });

  it("posts only the selection and the current question token from this meeting's window", async () => {
    api.mockResolvedValueOnce({ meeting: { id: "m", threadId: "thread-m" } });
    await startMeeting({ id: "room" }, store);
    const held = openMeeting()!;
    const { client } = JSON.parse(api.mock.calls[0]![1].body);
    const confirmed = [{ id: "next", role: "bot", kind: "text", at: 1, text: "What is next?" }];
    api.mockResolvedValueOnce({ ok: true, messages: confirmed });
    await expect(answerMeetingBlocker(held, "question-1", { pick: 3 })).resolves.toEqual(confirmed);
    const [[path, request]] = posts("blockers");
    expect([path, request.method, JSON.parse(request.body)]).toEqual([
      "/api/groups/room/meetings/m/blockers", "POST", { client, token: "question-1", action: { pick: 3 } },
    ]);
    api.mockResolvedValueOnce({ ok: true, messages: confirmed });
    const interrupted = answerMeetingBlocker(held, "question-2", { later: true });
    endCall();
    await expect(interrupted).resolves.toEqual([]);
    await answerMeetingBlocker(held, "question-1", { pick: 2 });
    expect(posts("blockers")).toHaveLength(2);
  });

  it("hangs up when the server says the meeting is over", async () => {
    api.mockResolvedValueOnce({ meeting: { id: "meeting-1", threadId: "thread-m" } });
    await startMeeting({ id: "room-1" }, store);
    api.mockRejectedValueOnce(new ApiError("This meeting has ended.", 409, { code: "meeting_over" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(currentCall()).toBeNull();
    expect(store.dispatch).toHaveBeenLastCalledWith({ type: "error", message: "The call ended by itself. Call again to keep talking." });
  });

  it("asks for no thread to be left when the Mac app's microphone never opened, and closes the one it opened", async () => {
    vi.stubGlobal("window", { ogb: { speechStop: vi.fn(async () => {}), roomSpeech: {} } });
    const beside = { dispatch: vi.fn(), state: () => ({ config: null, groups: [], forkPanel: { threadId: "thread-m" } }) as never };
    const sent = () => JSON.parse(posts("end").at(-1)![1].body);
    api.mockResolvedValueOnce({ meeting: { id: "meeting-1", threadId: "thread-m" } });
    await startMeeting({ id: "room-1" }, beside);
    api.mockResolvedValueOnce({ discarded: true });
    endCall("room-1");
    expect(sent()).toMatchObject({ unopened: true });
    expect(endedMeetingThread()).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(beside.dispatch).toHaveBeenLastCalledWith({ type: "closeForkPanel" });

    api.mockResolvedValueOnce({ meeting: { id: "meeting-2", threadId: "thread-2" } });
    await startMeeting({ id: "room-1" }, beside);
    meetingHeard("meeting-2");
    endCall("room-1");
    expect(sent()).not.toHaveProperty("unopened");
    expect(endedMeetingThread()).toBe("thread-2");
  });

  it("immediately signals a new breath even during the previous one's throttle window", async () => {
    api.mockResolvedValue({ meeting: { id: "m", threadId: "thread-m" } });
    await startMeeting({ id: "room" }, store);
    const held = openMeeting()!;
    meetingHearing(held, true);
    await vi.advanceTimersByTimeAsync(200);
    meetingHearing(held, false);
    expect(posts("hearing")).toHaveLength(1);
    meetingHearing(held, true);
    expect(posts("hearing")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1200);
    meetingHearing(held, false);
    expect(posts("hearing")).toHaveLength(3);
    endCall();
    meetingHearing(held, true);
    expect(posts("hearing")).toHaveLength(3);
  });

  it("opens only the meeting asked for last when two starts overlap, and ends the other", async () => {
    const waiting = new Map<string, (value: unknown) => void>();
    api.mockImplementation((path: string) => path.endsWith("/meetings") ? new Promise((resolve) => { waiting.set(path, resolve); }) : Promise.resolve({}));
    const first = startMeeting({ id: "room-1" }, store);
    const second = startMeeting({ id: "room-2" }, store);
    waiting.get("/api/groups/room-2/meetings")!({ meeting: { id: "meeting-2", threadId: "thread-2" } });
    await second;
    waiting.get("/api/groups/room-1/meetings")!({ meeting: { id: "meeting-1", threadId: "thread-1" } });
    await first;
    expect(openMeeting()).toMatchObject({ id: "meeting-2" });
    expect([currentCall(), callThread()]).toEqual(["room-2", "thread-2"]);
    expect(openRoomThreadThen).toHaveBeenCalledOnce();
    expect(posts("end").map(([path]) => path)).toEqual(["/api/groups/room-1/meetings/meeting-1/end"]);
  });

  it("starts once for a double press and says why a start was refused", async () => {
    let answer: (value: unknown) => void = () => {};
    api.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const first = startMeeting({ id: "room-1" }, store);
    await startMeeting({ id: "room-1" }, store);
    answer({ meeting: { id: "meeting-1", threadId: "thread-m" } });
    await first;
    expect(api.mock.calls.filter(([path]) => path === "/api/groups/room-1/meetings")).toHaveLength(1);
    endCall();
    api.mockRejectedValueOnce(new ApiError("busy", 409, { code: "meeting_elsewhere" }));
    await startMeeting({ id: "room-2" }, store);
    expect(store.dispatch).toHaveBeenLastCalledWith({ type: "error", message: "This room already has a meeting going in another window." });
    expect(currentCall()).toBeNull();
  });
});

describe("what a meeting call reads aloud", () => {
  it("reads a short reply whole and a long one up to its sentences, then says where the rest is", () => {
    expect(spokenReply("  The footer is fixed. ", "Theo")).toBe("The footer is fixed.");
    const long = `${"The deploy went out this morning and the checks passed. ".repeat(6)}${"word ".repeat(40)}`;
    const said = spokenReply(long, "Theo");
    expect(said.endsWith("More in the thread.")).toBe(true);
    expect(said.split(/\s+/).length).toBeLessThanOrEqual(44);
    expect(spokenReply("word ".repeat(80), "Theo")).toContain("…");
  });

  it("shortens a long reply in a language written without spaces too", () => {
    const sentence = "調査結果を確認しました。";
    expect(spokenReply(sentence.repeat(2), "Theo")).toBe(sentence.repeat(2));
    const said = spokenReply(sentence.repeat(80), "Theo");
    expect(said).toMatch(/^(?:調査結果を確認しました。){2,9} .*More in the thread\.$/);
  });

  it("names the meeting thread by its day", () => {
    expect(meetingTitle(new Date(2026, 11, 18), "en-GB")).toBe("Meeting · 18 Dec");
  });
});
