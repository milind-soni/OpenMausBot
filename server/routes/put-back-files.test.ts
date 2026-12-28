import { expect, it, vi } from "vitest";
import { buildTurnDigest } from "../digest.ts";
import type { BotRecord, Message } from "../store.ts";
import { createPutBackTurnFiles, redoStep } from "./put-back-files.ts";

it("refuses put-back and redo when oversized outputs make the settled file list incomplete", async () => {
  const bot = { id: "test", threadId: "thread" } as BotRecord;
  const digest = buildTurnDigest({
    botId: bot.id, threadId: bot.threadId, turnId: "turn", at: 1, durationMs: 1,
    activities: [], memory: [], reply: "Done", hookCoverage: "full",
    files: { changed: ["source.txt"], added: [], deleted: [], truncated: 1, kept: true },
  });
  expect(digest.files).toEqual({ changed: ["source.txt"], added: [], deleted: [], truncated: 1 });
  const messages: Message[] = [
    { id: "request", at: 1, role: "user", kind: "text", text: "Make output" },
    { id: "summary", at: 2, role: "bot", kind: "digest", turnId: "turn", requestMessageId: "request", digest },
  ];
  const putBackFiles = vi.fn();
  const patchMessage = vi.fn();
  const store = { messagesFor: () => messages, patchMessage, activePath: () => messages };
  const putBack = createPutBackTurnFiles(store, putBackFiles);
  expect((await putBack(bot, "turn", false, () => false)).status).toBe(404);
  expect((await redoStep(store, putBack, bot, "turn", "request", () => false, () => false))?.status).toBe(404);
  expect(putBackFiles).not.toHaveBeenCalled();
  expect(patchMessage).not.toHaveBeenCalled();
});
