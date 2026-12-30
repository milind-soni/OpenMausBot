import { expect, it, vi } from "vitest";
import type { Message } from "../store.ts";
import { createTurnCapture } from "./turn-capture.ts";

it.each(["private", "room"])("shares the feedback decision with %s memory capture", async mode => {
  const from = mode === "room" ? { botId: "scout", name: "Scout", color: "blue" } : undefined;
  const messages: Message[] = [
    { id: "a", role: "bot", kind: "text", at: 1, text: "Friday, led by Sam.", from },
    { id: "b", role: "user", kind: "text", at: 2, text: "Owner first.", sendId: "sent" },
    { id: "c", role: "bot", kind: "text", at: 3, text: "Sam, launching Friday.", turnId: "turn", from },
  ];
  const generateText = vi.fn(async () => JSON.stringify({ kind: "feedback", preference: "Owner first" }));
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
