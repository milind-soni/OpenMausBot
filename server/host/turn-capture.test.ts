import { expect, it, vi } from "vitest";
import type { Message } from "../store.ts";
import { createTurnCapture } from "./turn-capture.ts";

const cases = ["private", "room"].flatMap(mode => ["feedback", "temporary", "uncertain"].map(kind => ({ mode, kind })));

it.each(cases)("shares the $kind decision with $mode memory capture", async ({ mode, kind }) => {
  const from = mode === "room" ? { botId: "scout", name: "Scout", color: "blue" } : undefined;
  const messages: Message[] = [
    { id: "a", role: "bot", kind: "text", at: 1, text: "Friday, led by Sam.", from },
    { id: "b", role: "user", kind: "text", at: 2, text: "Owner first.", sendId: "sent" },
    { id: "c", role: "bot", kind: "text", at: 3, text: "Sam, launching Friday.", turnId: "turn", from },
  ];
  const generateText = vi.fn(async () => JSON.stringify({ kind, preference: kind === "feedback" ? "Owner first" : "" }));
  const capture = createTurnCapture({
    ownerSent: sender => !sender,
    store: {
      activePath: () => messages,
      patchMessage: (_, id, patch) => Object.assign(messages.find(m => m.id === id)!, patch),
    },
    writer: () => ({ generateText }),
    roomEnabled: () => true,
    roomFeedsBot: () => true,
  });
  const read = () => mode === "room" ? capture.captureRoomTurnFor("chat", "scout", "turn") : capture.captureTurnFor("chat", "turn");
  expect(read()?.person).toBe("Owner first.");
  await capture.feedbackCheck("scout", "chat", messages, messages[1])!.decide();
  expect(await capture.canLearnFromTurn("scout", "chat", "turn")).toBe(false);
  expect(generateText).toHaveBeenCalledOnce();
  expect(messages.map(m => m.skipMemoryCapture)).toEqual([undefined, true, true]);
  expect(read()).toBeNull();
});

it.each(["private", "room"])("keeps learning from a follow-up in a %s chat when the engine cannot run the check", async mode => {
  const from = mode === "room" ? { botId: "scout", name: "Scout", color: "blue" } : undefined;
  const messages: Message[] = [
    { id: "a", role: "bot", kind: "text", at: 1, text: "Friday, led by Sam.", from },
    { id: "b", role: "user", kind: "text", at: 2, text: "Remember that my sister is called Ana.", sendId: "sent" },
    { id: "c", role: "bot", kind: "text", at: 3, text: "Noted: your sister is called Ana.", turnId: "turn", from },
  ];
  const patchMessage = vi.fn();
  const capture = createTurnCapture({
    ownerSent: sender => !sender, store: { activePath: () => messages, patchMessage },
    writer: () => null, roomEnabled: () => true, roomFeedsBot: () => true,
  });
  expect(capture.feedbackCheck("scout", "chat", messages, messages[1])).toBeUndefined();
  expect(await capture.canLearnFromTurn("scout", "chat", "turn")).toBe(true);
  expect(patchMessage).not.toHaveBeenCalled();
});
