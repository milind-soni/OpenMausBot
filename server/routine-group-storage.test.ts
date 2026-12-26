import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it } from "vitest";
import { AutomationFile } from "./automation-storage.ts";
import { restoreGroupReceipts, saveGroupChange } from "./routine-group-storage.ts";
import type { RoutineRequestReceipt } from "./routine-request-receipt.ts";

let dir: string, file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "group-recovery-"));
  file = join(dir, "routines.json");
});
const receipt: RoutineRequestReceipt = {
  requestId: "request", messageId: "message", threadId: "thread", botId: "a", resultId: "removed",
  fingerprintVersion: 1, fingerprint: "a".repeat(64), action: "delete", appliedAt: 123,
  previousBotIds: ["a", "b"], groupSnapshot: {
    name: "Group", instructions: "Summarize", schedule: { type: "daily", time: "09:00", weekdays: [1] },
    enabled: true, runOn: "maus", durationMinutes: 10,
  },
};

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("retains group recovery after an older reader prunes receipts and a new save fails", () => {
  writeFileSync(file, "{}");
  saveGroupChange(file, [], [receipt], () => {});
  const recovered = restoreGroupReceipts(file, []);
  expect(recovered).toEqual([receipt]);
  expect(() => saveGroupChange(file, recovered, [{ ...receipt, restoredId: "new" }], () => {
    throw new Error("Save failed");
  })).toThrow("Save failed");
  expect(restoreGroupReceipts(file, [])).toEqual([receipt]);
});

it("keeps normal scheduler data readable when private recovery data is damaged", () => {
  writeFileSync(file + ".group-undo", "{");
  expect(restoreGroupReceipts(file, [receipt])).toEqual([receipt]);
});

it("never restores stale private receipts after a failure following rename", () => {
  writeFileSync(file, "{}");
  saveGroupChange(file, [], [receipt], () => {});
  expect(() => saveGroupChange(file, [receipt], [{ ...receipt, restoredId: "new" }], stage => {
    stage?.(file + ".123.4c9daa7e-e9a6-4324-bbeb-a3c7023273f7.tmp");
    writeFileSync(file, JSON.stringify({ routines: [{ id: "new" }] }));
    throw new Error("After rename");
  })).toThrow("After rename");
  expect(restoreGroupReceipts(file, [])).toEqual([]);
});

it("does not commit a group deletion if private recovery cannot be written", () => {
  mkdirSync(file + ".group-undo");
  let committed = false;
  try {
    saveGroupChange(file, [], [receipt], () => { committed = true; });
  } catch {
    // A failed private write may reject the mutation.
  }
  expect(committed).toBe(false);
});

it("only promotes an interrupted private save with matching scheduler evidence", () => {
  const restored = { ...receipt, restoredId: "new" };
  const staged = JSON.stringify({ stable: [], pending: [restored] });
  writeFileSync(file + ".group-undo", staged);
  expect(restoreGroupReceipts(file, [])).toEqual([]);
  expect(restoreGroupReceipts(file, [receipt])).toEqual([receipt]);
  expect(restoreGroupReceipts(file, [])).toEqual([]);
  writeFileSync(file + ".group-undo", staged);
  expect(restoreGroupReceipts(file, [restored])).toEqual([restored]);
  expect(restoreGroupReceipts(file, [])).toEqual([restored]);
});

it("ties interrupted recovery to the main scheduler rename, even with separate events", () => {
  const restored = { ...receipt, restoredId: "new" };
  const disk = new AutomationFile(file, "routines");
  const path = file + ".group-undo";
  let staged = "";
  saveGroupChange(file, [receipt], [restored], stage => {
    disk.write({
      routines: [{ id: "new", schedule: { type: "daily" } }, { id: "event", schedule: { type: "event" } }],
      runs: [], routineRequestReceipts: [restored],
    }, tmp => {
      stage?.(tmp);
      staged = file + JSON.parse(readFileSync(path, "utf8")).staged;
      expect(staged).toBe(tmp);
      expect(JSON.parse(readFileSync(tmp, "utf8")).routines.map((item: { id: string }) => item.id)).toEqual(["new"]);
    });
  });
  expect(staged).not.toBe("");
  expect(existsSync(staged)).toBe(false);
  expect(restoreGroupReceipts(file, [])).toEqual([restored]);
});

it("retains the original update when interrupted before the Undo rename", () => {
  const prior = { ...receipt, action: "update" as const, groupRevision: 124 };
  const restored = { ...prior, restoredRevision: 125 };
  const suffix = ".123.4c9daa7e-e9a6-4324-bbeb-a3c7023273f7.tmp";
  writeFileSync(file + suffix, JSON.stringify({
    routines: [{ id: prior.resultId, updatedAt: 125 }], routineRequestReceipts: [restored],
  }), { mode: 0o600 });
  writeFileSync(file + ".group-undo", JSON.stringify({ stable: [], pending: [restored], staged: suffix }));
  expect(restoreGroupReceipts(file, [])).toEqual([prior]);
});

it("keeps the previous schedule and receipts when a group save cannot write events", () => {
  const disk = new AutomationFile(file, "routines");
  const original = { routines: [{ id: "removed", schedule: { type: "daily" } }], runs: [] };
  disk.write(original);
  mkdirSync(join(dir, "routines-events.json"));
  expect(() => saveGroupChange(file, [], [receipt], stage => disk.write({
    routines: [{ id: "event", schedule: { type: "event" } }], runs: [], routineRequestReceipts: [receipt],
  }, stage))).toThrow();
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(original);
  expect(restoreGroupReceipts(file, [])).toEqual([]);
});

it.each(["reject", "rename"] as const)("reverts staged event rows after %s failure and permits retry", failure => {
  const disk = new AutomationFile(file, "routines");
  const events = join(dir, "routines-events.json");
  const original = { routines: [{ id: "removed", schedule: { type: "daily" } }], runs: [] };
  const changed = { routines: [{ id: "event", schedule: { type: "event" } }], runs: [] };
  disk.write(original);
  expect(() => disk.write(changed, tmp => {
    if (failure === "reject") throw new Error("Rejected");
    rmSync(tmp);
  })).toThrow();
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(original);
  expect(existsSync(events)).toBe(false);
  disk.write(changed);
  expect(JSON.parse(readFileSync(events, "utf8")).routines).toEqual(changed.routines);
});

it("restores existing event rows after a failed scheduler rename", () => {
  const disk = new AutomationFile(file, "routines");
  const events = join(dir, "routines-events.json");
  disk.write({ routines: [{ id: "old", schedule: { type: "event" } }], runs: [] });
  const prior = readFileSync(events, "utf8");
  expect(() => disk.write({ routines: [{ id: "new", schedule: { type: "daily" } }], runs: [] },
    tmp => rmSync(tmp))).toThrow();
  expect(readFileSync(events, "utf8")).toBe(prior);
});
