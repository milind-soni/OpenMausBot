import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AutomationFile, automationStatePath, readAutomationMain, withAutomationState } from "./automation-storage.ts";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const file = () => { const dir = mkdtempSync(join(tmpdir(), "omb-event-store-")); dirs.push(dir); return join(dir, "routines.json"); };
it("keeps event definitions, state, runs and receipts together, invisible to older schedulers", () => {
  const path = file(), disk = new AutomationFile(path, "routines");
  const event = { id: "event", schedule: { type: "event" }, scriptRun: { state: { count: 2 } } };
  const timed = { id: "timed", schedule: { type: "daily" } };
  disk.write(JSON.stringify({ version: 1, routines: [timed, event], runs: [{ id: "run", routineId: "event", event: { id: "delivery" }, status: "queued" }], webhookRunReceipts: [{ webhookId: "automation:event", deliveryId: "delivery", runId: "run" }], routineRequestReceipts: [{ resultId: "event" }] }));
  const main = JSON.parse(readFileSync(path, "utf8")), events = JSON.parse(readFileSync(automationStatePath(path), "utf8"));
  expect(main).toMatchObject({ routines: [timed], runs: [], webhookRunReceipts: [], routineRequestReceipts: [] });
  expect(events).toMatchObject({ routines: [event], runs: [{ id: "run" }], routineRequestReceipts: [{ resultId: "event" }] });
  expect(withAutomationState(path, main, ["routines", "runs", "webhookRunReceipts", "routineRequestReceipts"]).routines).toEqual([timed, event]);
  unlinkSync(path);
  expect(withAutomationState(path, JSON.parse(readAutomationMain(path, "routines")), ["routines", "runs", "webhookRunReceipts", "routineRequestReceipts"]).routines).toEqual([event]);
});
it("keeps new waits out of the legacy wait file and refuses malformed event state", () => {
  const path = file(), disk = new AutomationFile(path, "waits");
  const legacy = { id: "old", condition: { kind: "file_exists" } }, event = { id: "new", condition: { kind: "thread_settled" } };
  disk.write(JSON.stringify({ version: 1, waits: [legacy, event] }));
  expect(JSON.parse(readFileSync(path, "utf8")).waits).toEqual([legacy]);
  expect(JSON.parse(readFileSync(automationStatePath(path), "utf8")).waits).toEqual([event]);
  writeFileSync(automationStatePath(path), "{bad");
  expect(() => withAutomationState(path, { waits: [] }, ["waits"])).toThrow();
});
