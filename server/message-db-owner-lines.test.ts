import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

let dir = "", db: typeof import("./message-db.ts"), ownerLines: typeof import("./message-db-owner-lines.ts").ownerLines;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "owner-lines-"));
  vi.stubEnv("OMB_DATA_DIR", dir);
  vi.resetModules();
  db = await import("./message-db.ts");
  ({ ownerLines } = await import("./message-db-owner-lines.ts"));
});
afterAll(() => { db.closeMessageDb(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

it("tells a person's lines from a bot's, another bot's request and an automation's, in the order they were written", () => {
  const line = { kind: "text", text: "hi" } as const, sender = { id: "p_ana", name: "Ana" };
  const saved = [{ ...line, kind: "options", role: "bot", helperIntro: true }, { ...line, role: "user", sender }, { ...line, role: "user" },
    { ...line, role: "user", sender, peerAsk: { botId: "b", name: "B" } }, { ...line, role: "user", automated: true }, { ...line, kind: "activity", role: "bot" }];
  saved.forEach((one, n) => db.insertMessage("chat", { id: `m${9 - n}`, at: 50 - n, ...one } as never));
  db.insertMessage("other", { id: "x", at: 1, ...line, role: "user" } as never);
  const none = { person: false, bot: false, automated: false, helperIntro: false };
  expect(ownerLines("chat")).toEqual([{ ...none, at: 50, bot: true, helperIntro: true }, { ...none, at: 49, person: true, sender: "p_ana" }, { ...none, at: 48, person: true },
    { ...none, at: 47, sender: "p_ana" }, { ...none, at: 46, automated: true }, { ...none, at: 45, bot: true }]);
  expect(ownerLines("chat", 2)).toHaveLength(2);
  expect(ownerLines("nothing")).toEqual([]);
});
