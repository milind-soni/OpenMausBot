import { describe, expect, it } from "vitest";

import { roomCaptureTurn } from "./room-capture.ts";
import type { Message } from "../store.ts";

const phone = { name: "Omkar", id: "p_phone" };
const teammate = { name: "Asha", id: "p_asha" };
const ownerSent = (sender: Message["sender"]) => !sender || sender.id === phone.id;
const said = (text: string, sender?: Message["sender"]): Message => ({ id: text, at: 1, role: "user", kind: "text", text, ...(sender ? { sender } : {}) });
const reply: Message = { id: "reply", at: 2, role: "bot", kind: "text", text: "Noted.", turnId: "t1", from: { botId: "bot", name: "Scout", color: "" } };

describe("a room turn's capture", () => {
  it("excludes dismissed feedback, other people's reruns and unattended input", () => {
    const message = said("Always do this", phone);
    for (const patch of [{ skipMemoryCapture: true }, { wordsFrom: teammate }, { relayed: true }, { automated: true }, { via: "api" as const }]) {
      expect(roomCaptureTurn([{ ...message, ...patch }, reply], "bot", "t1", ownerSent)).toBeNull();
    }
    expect(roomCaptureTurn([message, { ...reply, skipMemoryCapture: true }], "bot", "t1", ownerSent)).toBeNull();
  });

  it("files a line from the owner's paired phone as the person's, and a teammate's as another's", () => {
    const turn = roomCaptureTurn([said("I moved to Bangalore", phone), said("Ship it Friday", teammate), reply], "bot", "t1", ownerSent);
    expect(turn?.room).toEqual([
      { by: "person", name: "Person", text: "I moved to Bangalore" },
      { by: "other", name: "Asha", text: "Ship it Friday" },
    ]);
    expect(turn).toMatchObject({ person: "I moved to Bangalore", owner: false });
  });

  it("is the owner's when only they spoke, from their phone", () => {
    expect(roomCaptureTurn([said("I moved to Bangalore", phone), reply], "bot", "t1", ownerSent)).toMatchObject({ owner: true });
  });
});
