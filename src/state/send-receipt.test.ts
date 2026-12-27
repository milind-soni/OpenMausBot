import { describe, expect, it } from "vitest";

import { readDirectSendReceipt, readSteerQueuedReceipt } from "./send-receipt";

describe("readDirectSendReceipt", () => {
  it("accepts a transcript row or a queued chip", () => {
    expect(readDirectSendReceipt({ message: { id: "m1" }, threadId: "t1" })).toEqual({
      kind: "message", threadId: "t1", message: { id: "m1" },
    });
    expect(readDirectSendReceipt({ queued: true, threadId: "t1", queueId: "q1", reason: "capacity" })).toEqual({
      kind: "queued", threadId: "t1", queueId: "q1", reason: "capacity",
    });
  });

  it("treats a queued answer with no queue id as missing", () => {
    expect(readDirectSendReceipt({ queued: true, threadId: "t1" })).toEqual({ kind: "missing" });
    expect(readDirectSendReceipt({ ok: true })).toEqual({ kind: "missing" });
    expect(readDirectSendReceipt(null)).toEqual({ kind: "missing" });
  });
});

describe("readSteerQueuedReceipt", () => {
  it("keeps a steered row and a queued fallback apart", () => {
    expect(readSteerQueuedReceipt({
      steered: true, threadId: "t1", messages: [{ id: "m1" }], queueIds: ["q1"],
    })).toMatchObject({ kind: "steered", threadId: "t1", queueIds: ["q1"] });
    expect(readSteerQueuedReceipt({ queued: true, threadId: "t1" })).toEqual({ kind: "queued", threadId: "t1" });
    expect(readSteerQueuedReceipt({ queued: true, threadId: "t1", blockedBy: "images" }))
      .toEqual({ kind: "queued", threadId: "t1", blockedBy: "images" });
  });

  it("treats an empty steer answer as missing", () => {
    expect(readSteerQueuedReceipt({ ok: true })).toEqual({ kind: "missing" });
  });
});
