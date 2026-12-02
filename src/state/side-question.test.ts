import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ api }));

import {
  askSideQuestion, currentSideQuestion, dismissSideQuestion, forkSideQuestion, openSideQuestion, resetSideQuestion,
} from "./side-question";

const target = { botId: "bot-1", threadId: "thread-1" };
const calls = () => api.mock.calls.map(([path, init]) => [path, init?.method, init?.body ? JSON.parse(init.body) : undefined]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("the /btw side conversation", () => {
  beforeEach(() => {
    api.mockReset();
    resetSideQuestion();
  });
  afterEach(() => resetSideQuestion());

  it("asks, shows the answer, and sends a follow-up with the same side id", async () => {
    api.mockResolvedValueOnce({ sideId: "side-1", text: "It is the test copy." });
    const asking = askSideQuestion(target, "  What is staging? ");
    expect(currentSideQuestion()).toMatchObject({ ...target, status: "asking", turns: [{ role: "user", text: "What is staging?" }] });
    await asking;
    expect(currentSideQuestion()).toMatchObject({ sideId: "side-1", status: "idle", turns: [{ role: "user", text: "What is staging?" }, { role: "bot", text: "It is the test copy." }] });
    api.mockResolvedValueOnce({ sideId: "side-1", text: "Yes." });
    await askSideQuestion(target, "Is it safe?");
    expect(currentSideQuestion()?.turns.map((turn) => turn.text)).toEqual(["What is staging?", "It is the test copy.", "Is it safe?", "Yes."]);
    expect(calls()).toEqual([
      ["/api/side-question", "POST", { ...target, text: "What is staging?" }],
      ["/api/side-question", "POST", { ...target, text: "Is it safe?", sideId: "side-1" }],
    ]);
  });

  it("asks one question at a time", async () => {
    const answer = deferred<unknown>();
    api.mockReturnValueOnce(answer.promise);
    const first = askSideQuestion(target, "First");
    await askSideQuestion(target, "Second");
    expect(api).toHaveBeenCalledTimes(1);
    answer.resolve({ sideId: "side-1", text: "One" });
    await first;
    expect(currentSideQuestion()?.turns).toHaveLength(2);
  });

  it("keeps a failed question with a retry that does not repeat it", async () => {
    api.mockRejectedValueOnce(new Error("Couldn't get an answer. Try again."));
    await askSideQuestion(target, "What is staging?");
    expect(currentSideQuestion()).toMatchObject({ status: "idle", error: { message: "Couldn't get an answer. Try again.", retry: "What is staging?" } });
    api.mockResolvedValueOnce({ sideId: "side-1", text: "A test copy." });
    await askSideQuestion(target, "What is staging?");
    expect(currentSideQuestion()).toMatchObject({ error: undefined, turns: [{ role: "user", text: "What is staging?" }, { role: "bot", text: "A test copy." }] });
  });

  it("forgets the conversation on the server when it is closed, and drops an answer that comes after", async () => {
    api.mockResolvedValueOnce({ sideId: "side-1", text: "One" });
    await askSideQuestion(target, "First");
    api.mockResolvedValue({});
    dismissSideQuestion();
    expect(currentSideQuestion()).toBeNull();
    expect(calls().at(-1)).toEqual(["/api/side-question/side-1", "DELETE", target]);

    const late = deferred<unknown>();
    api.mockReturnValueOnce(late.promise);
    const asking = askSideQuestion(target, "Second");
    dismissSideQuestion();
    openSideQuestion(target);
    late.resolve({ sideId: "side-2", text: "Too late" });
    await asking;
    expect(currentSideQuestion()).toMatchObject({ turns: [], status: "idle" });
    expect(calls().at(-1)).toEqual(["/api/side-question/side-2", "DELETE", target]);
  });

  it("ends the conversation beside one chat when asking beside another", async () => {
    api.mockResolvedValueOnce({ sideId: "side-1", text: "One" });
    await askSideQuestion(target, "First");
    api.mockResolvedValueOnce({});
    openSideQuestion({ botId: "bot-1", threadId: "thread-2" });
    expect(currentSideQuestion()).toMatchObject({ threadId: "thread-2", turns: [] });
    expect(calls().at(-1)).toEqual(["/api/side-question/side-1", "DELETE", target]);
  });

  it("refocuses an open drawer instead of starting over", async () => {
    api.mockResolvedValueOnce({ sideId: "side-1", text: "One" });
    await askSideQuestion(target, "First");
    const before = currentSideQuestion()!;
    openSideQuestion(target);
    expect(currentSideQuestion()).toMatchObject({ sideId: "side-1", turns: before.turns, focus: before.focus + 1 });
  });

  it("turns the conversation into a fork and opens it beside the chat", async () => {
    api.mockResolvedValueOnce({ sideId: "side-1", text: "One" });
    await askSideQuestion(target, "First");
    const dispatch = vi.fn();
    const bot = { id: "bot-1", name: "Atlas" };
    api.mockResolvedValueOnce({ bot, task: { threadId: "fork-1" } });
    await forkSideQuestion(dispatch);
    expect(calls().at(-1)).toEqual(["/api/bots/bot-1/tasks/thread-1/forks", "POST", { side: "side-1" }]);
    expect(currentSideQuestion()).toBeNull();
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "botPatched", bot },
      { type: "openForkPanel", kind: "bot", ownerId: "bot-1", threadId: "fork-1", focusComposer: true },
    ]);
  });

  it("keeps the conversation when the fork is refused", async () => {
    api.mockResolvedValueOnce({ sideId: "side-1", text: "One" });
    await askSideQuestion(target, "First");
    api.mockRejectedValueOnce(new Error("Wait for this conversation to finish before forking it."));
    const dispatch = vi.fn();
    await forkSideQuestion(dispatch);
    expect(currentSideQuestion()).toMatchObject({ sideId: "side-1", status: "idle", error: { message: "Wait for this conversation to finish before forking it." } });
    expect(currentSideQuestion()?.error?.retry).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("stops fetching an answer once the drawer closes", async () => {
    const late = deferred<unknown>();
    api.mockReturnValueOnce(late.promise);
    const asking = askSideQuestion(target, "Quick one");
    const signal = (api.mock.calls[0]![1] as RequestInit).signal!;
    expect(signal.aborted).toBe(false);
    dismissSideQuestion();
    expect(signal.aborted).toBe(true);
    late.reject(new DOMException("aborted", "AbortError"));
    await asking;
    expect(currentSideQuestion()).toBeNull();
  });

  it("replaces a failed question with a different one, so it shows what the server keeps", async () => {
    api.mockRejectedValueOnce(new Error("Couldn't get an answer. Try again."));
    await askSideQuestion(target, "First try");
    api.mockResolvedValueOnce({ sideId: "side-1", text: "Answer" });
    await askSideQuestion(target, "Something else");
    expect(currentSideQuestion()?.turns).toEqual([{ role: "user", text: "Something else" }, { role: "bot", text: "Answer" }]);
  });

  it("keeps a failed follow-up retryable after a refused fork", async () => {
    api.mockResolvedValueOnce({ sideId: "side-1", text: "One" });
    await askSideQuestion(target, "First");
    api.mockRejectedValueOnce(new Error("Couldn't get an answer. Try again."));
    await askSideQuestion(target, "Second");
    api.mockRejectedValueOnce(new Error("Wait for this conversation to finish before forking it."));
    await forkSideQuestion(vi.fn());
    expect(currentSideQuestion()?.error).toEqual({ message: "Wait for this conversation to finish before forking it.", retry: "Second" });
    api.mockResolvedValueOnce({ sideId: "side-1", text: "Two" });
    await askSideQuestion(target, "Second");
    expect(currentSideQuestion()?.turns.map((turn) => turn.text)).toEqual(["First", "One", "Second", "Two"]);
  });
});
