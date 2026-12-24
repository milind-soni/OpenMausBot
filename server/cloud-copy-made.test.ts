import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { madeOf, madeParts, recordMade } from "./cloud-copy-made.ts";
import type { BotRecord } from "./store.ts";

const bot = (extra: Partial<BotRecord> = {}): BotRecord => ({ id: "fresh-1", threadId: "t-1", name: "Fresh", title: "", description: "", soul: "", notifications: true, color: "blue",
  unread: false, modelSelection: { instanceId: "claude", model: "m" }, resumeCursors: {}, createdAt: 1, hidden: true, approvalMode: "ask", ...extra } as unknown as BotRecord);

it("keeps what a bot a copy asked for was made with, part by part as a copy compares it, and nothing for any other bot", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "made-"));
  expect(madeOf(dataDir, "fresh-1")).toBeNull();
  recordMade(dataDir, bot());
  const made = madeOf(dataDir, "fresh-1")!;
  expect(made).toEqual(madeParts(bot()));
  expect(Object.keys(made)).toEqual(expect.arrayContaining(["soul", "access", "archived", "chief"]));
  expect(made.access).not.toBe(madeParts(bot({ approvalMode: "full" } as Partial<BotRecord>)).access);
  expect(madeOf(dataDir, "other")).toBeNull();
});
