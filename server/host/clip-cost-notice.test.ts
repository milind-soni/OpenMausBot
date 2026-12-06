import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import type { Message } from "../store.ts";
import { CLIP_NOTICE_FILE, createClipCostNotice } from "./clip-cost-notice.ts";

const setup = (dataDir: string, person: (threadId: string) => string | undefined = () => "ana@example.com") => {
  const lines: Array<{ threadId: string; line: Partial<Message> }> = [];
  const notice = createClipCostNotice({
    dataDir, person, language: () => "en",
    store: { appendMessage: (threadId: string, line: Partial<Message>) => { lines.push({ threadId, line }); return line as Message; } } as never,
  });
  return { notice, lines };
};

it("tells each person once per provider, with the day's cap, and remembers it across a restart", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-clip-notice-"));
  const first = setup(dataDir);
  first.notice.tell("t1", "OpenRouter", 20);
  first.notice.tell("t2", "OpenRouter", 20);
  expect(first.lines).toEqual([{ threadId: "t1", line: { role: "bot", kind: "activity", tool: { name: "notice: Clips cost money on your OpenRouter key: each one is charged there. Bots spend at most $20.00 a day on clips.", ok: true } } }]);
  first.notice.tell("t1", "ModelGo", 20);
  expect(first.lines).toHaveLength(2);
  expect(JSON.parse(readFileSync(join(dataDir, CLIP_NOTICE_FILE), "utf8")).told).toHaveLength(2);

  const restarted = setup(dataDir);
  restarted.notice.tell("t3", "OpenRouter", 20);
  restarted.notice.tell("t3", "ModelGo", 20);
  expect(restarted.lines).toEqual([]);

  const someoneElse = setup(dataDir, () => "bo@example.com");
  someoneElse.notice.tell("t4", "OpenRouter", 20);
  expect(someoneElse.lines).toHaveLength(1);
});
