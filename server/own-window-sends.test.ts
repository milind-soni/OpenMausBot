import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { ownersLine, ownWindowLine, ownWindowSendStarting } from "./own-window-sends.ts";

describe("lines the desktop app's own window sent", () => {
  it("knows a noted line by its thread, send and words, and nothing else", () => {
    const threadId = randomUUID(), sendId = randomUUID(), text = "list my lent Mac";
    const line = { role: "user", sendId, text };
    expect(ownWindowLine(threadId, line)).toBe(false);
    ownWindowSendStarting(threadId, sendId, text)(true);
    expect(ownWindowLine(threadId, line)).toBe(true);
    expect(ownWindowLine(randomUUID(), line)).toBe(false);
    expect(ownWindowLine(threadId, { ...line, text: "other words" })).toBe(false);
    expect(ownWindowLine(threadId, { ...line, sendId: randomUUID() })).toBe(false);
    expect(ownWindowLine(threadId, undefined)).toBe(false);
  });

  it("never a signed-in person's, a bot's, a relayed or an app's line, even with the same send", () => {
    const threadId = randomUUID(), sendId = randomUUID(), text = "use my Mac";
    ownWindowSendStarting(threadId, sendId, text)(true);
    const line = { role: "user", sendId, text };
    expect(ownWindowLine(threadId, { ...line, sender: { name: "Guest", id: "p_guest" } })).toBe(false);
    expect(ownWindowLine(threadId, { ...line, peerAsk: { botId: "b" } })).toBe(false);
    expect(ownWindowLine(threadId, { ...line, relayed: true })).toBe(false);
    expect(ownWindowLine(threadId, { ...line, via: "api" })).toBe(false);
    expect(ownWindowLine(threadId, { ...line, fromApp: { messageId: "card" } })).toBe(false);
    expect(ownWindowLine(threadId, { ...line, aside: true })).toBe(false);
    expect(ownWindowLine(threadId, { ...line, role: "bot" })).toBe(false);
  });

  it("knows a send while it is being accepted, and keeps it only once one was accepted", () => {
    const threadId = randomUUID(), sendId = randomUUID(), text = "open my lent Mac";
    const line = { role: "user", sendId, text };
    const refused = ownWindowSendStarting(threadId, sendId, text);
    expect(ownWindowLine(threadId, line), "the turn it starts may set up before the send answers").toBe(true);
    refused(false);
    expect(ownWindowLine(threadId, line)).toBe(false);
    const first = ownWindowSendStarting(threadId, sendId, text), retry = ownWindowSendStarting(threadId, sendId, text);
    retry(false);
    expect(ownWindowLine(threadId, line), "a refused retry does not take the first send's proof").toBe(true);
    first(true);
    first(false);
    expect(ownWindowLine(threadId, line)).toBe(true);
  });

  it("keeps a companion phone's line apart: the owner's for lent computers, never the window's own", () => {
    const threadId = randomUUID(), sendId = randomUUID(), text = "list my lent PC";
    const line = { role: "user", sendId, text };
    ownWindowSendStarting(threadId, sendId, text, "companion")(true);
    expect(ownersLine(threadId, line)).toBe(true);
    expect(ownWindowLine(threadId, line)).toBe(false);
    expect(ownersLine(threadId, { ...line, fromApp: { messageId: "card" } })).toBe(false);
    expect(ownersLine(threadId, { ...line, sender: { name: "Guest", id: "p_guest" } })).toBe(false);
    const windowSend = randomUUID();
    ownWindowSendStarting(threadId, windowSend, text)(true);
    expect(ownersLine(threadId, { ...line, sendId: windowSend })).toBe(true);
    expect(ownWindowLine(threadId, { ...line, sendId: windowSend })).toBe(true);
  });

  it("keeps a window send's proof however many companion sends follow", () => {
    const threadId = randomUUID(), sendId = randomUUID(), text = "list my lent PC";
    ownWindowSendStarting(threadId, sendId, text)(true);
    for (let i = 0; i < 600; i += 1) ownWindowSendStarting(threadId, randomUUID(), text, "companion")(true);
    expect(ownWindowLine(threadId, { role: "user", sendId, text })).toBe(true);
  });
});
