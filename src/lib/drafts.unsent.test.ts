// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerSendSnapshot } from "./drafts";

const relaunch = async () => {
  vi.resetModules();
  return import("./drafts");
};
type Drafts = Awaited<ReturnType<typeof relaunch>>;

const draftId = "bot:pepper:thread";
const requestText = 'Read this\n<attached-file path="/tmp/orders.csv" name="orders.csv" />';
const snapshot = (sendId: string, extra: Partial<ComposerSendSnapshot> = {}): ComposerSendSnapshot =>
  ({ draftId, revision: 0, sendId, threadId: "thread", text: "Read this", requestText, attachments: [], ...extra });
const waiting = (drafts: Drafts, id = draftId) => drafts.failedComposerSends(id).map((send) => send.sendId);

describe("a send the server has not confirmed", () => {
  let drafts: Drafts;
  beforeEach(async () => {
    localStorage.clear();
    drafts = await relaunch();
  });

  it("comes back in its own conversation after a relaunch, with its text, files and send identity", async () => {
    drafts.holdUnsentSend(draftId, snapshot("send-1", { replyToId: "question", channelMode: "goal", mentions: ["scout"] }));
    expect(waiting(drafts), "nothing says it failed while it is still on its way").toEqual([]);

    drafts = await relaunch();
    expect(drafts.failedComposerSends(draftId)).toEqual([expect.objectContaining({
      sendId: "send-1", text: "Read this", requestText, threadId: "thread", replyToId: "question", channelMode: "goal", mentions: ["scout"],
    })]);
    expect(waiting(drafts, "bot:pepper:other")).toEqual([]);
  });

  it("is gone for good once the server confirms it, before or after the relaunch", async () => {
    drafts.holdUnsentSend(draftId, snapshot("before"));
    drafts.holdUnsentSend(draftId, snapshot("after"));
    drafts.confirmSend("before");

    drafts = await relaunch();
    expect(waiting(drafts)).toEqual(["after"]);
    drafts.confirmSend("after");
    expect(waiting(drafts)).toEqual([]);
    expect(waiting(await relaunch())).toEqual([]);
  });

  it("is gone once the person dismisses it", async () => {
    drafts.holdUnsentSend(draftId, snapshot("send-1"));
    drafts = await relaunch();
    drafts.forgetFailedComposerSend(draftId, drafts.failedComposerSends(draftId)[0]!.id);
    expect(waiting(await relaunch())).toEqual([]);
  });

  it("stays beside a newer draft when it failed, relaunch after relaunch", async () => {
    drafts.holdUnsentSend(draftId, snapshot("send-1"));
    drafts.markDraftEdited(draftId);
    expect(drafts.recoverFailedComposerSend(snapshot("send-1"))).toBe("outbox");
    drafts = await relaunch();
    expect(waiting(drafts)).toEqual(["send-1"]);
    expect(waiting(await relaunch())).toEqual(["send-1"]);
  });

  it("is offered once when it went back into the message box", async () => {
    drafts.holdUnsentSend(draftId, snapshot("send-1"));
    expect(drafts.recoverFailedComposerSend(snapshot("send-1"))).toBe("restored");
    drafts = await relaunch();
    expect(waiting(drafts)).toEqual([]);
    expect(drafts.getDraft(localStorage, draftId)).toBe("Read this");
    expect(drafts.restoredSendId(draftId)).toBe("send-1");
  });

  it("follows a blank chat's first message into the conversation it made, so a retry goes there", async () => {
    const blank = "bot:pepper:new-chat-pepper";
    drafts.holdUnsentSend(blank, snapshot("first", { draftId: blank, threadId: "new-chat-pepper" }));
    drafts.noteNewChatLanding("first", "made");
    drafts = await relaunch();
    expect(waiting(drafts, blank)).toEqual([]);
    expect(drafts.failedComposerSends("bot:pepper:made")).toEqual([expect.objectContaining({ sendId: "first", threadId: "made" })]);
  });

  it("drops the oldest when the messages together outgrow their share of storage", async () => {
    for (const sendId of ["oldest", "older", "newest"]) drafts.holdUnsentSend(draftId, snapshot(sendId, { requestText: "x".repeat(400_000) }));
    expect(waiting(await relaunch())).toEqual(["older", "newest"]);
  });

  it("ignores what is not a saved send", async () => {
    localStorage.setItem("omb-unsent-sends", JSON.stringify([null, 3, { sendId: "half" }]));
    expect(waiting(await relaunch())).toEqual([]);
    localStorage.setItem("omb-unsent-sends", "{");
    expect(waiting(await relaunch())).toEqual([]);
  });
});
