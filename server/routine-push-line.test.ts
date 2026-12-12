import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { RoutineManager, type RoutineInput } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-push-line-"));
  dirs.push(dir);
  const file = join(dir, "routines.json");
  const open = () => new RoutineManager({ file, botState: () => "ready", createTask: () => ({ threadId: "thread-1" }), startTurn: async () => {} });
  return { file, open, manager: open() };
}
const brief: RoutineInput = { name: "Brief", prompt: "Write my brief.", botId: "maus-1", schedule: { type: "daily", time: "09:00", weekdays: [1] } };

it("keeps the line through a restart and an update that does not name it, and an empty one removes it", () => {
  const h = harness();
  const { id } = h.manager.create({ ...brief, pushLine: "  Morning brief\nis ready " });
  expect(h.manager.listRoutines()[0]!.pushLine).toBe("Morning brief is ready");
  h.manager.update(id, { name: "Daily brief" });
  expect(h.open().listRoutines()[0]).toMatchObject({ name: "Daily brief", pushLine: "Morning brief is ready" });
  for (const pushLine of [null, "", "  ", "\uFEFF", `${"\u200B".repeat(100)}A`]) {
    h.manager.update(id, { pushLine: "Set again" });
    expect(h.manager.listRoutines()[0]!.pushLine).toBe("Set again");
    h.manager.update(id, { pushLine });
    expect(h.manager.listRoutines()[0]).not.toHaveProperty("pushLine");
  }
});

it("keeps a run's line as it stood when the run was made", async () => {
  const h = harness();
  const { id } = h.manager.create({ ...brief, pushLine: "Morning brief is ready" });
  await h.manager.runNow(id);
  h.manager.update(id, { pushLine: "Changed" });
  expect(h.manager.listRuns()[0]!.pushLine).toBe("Morning brief is ready");
});

it("loads routines saved before there was a line, and drops one that is not words", () => {
  const h = harness();
  h.manager.create(brief);
  expect(h.open().listRoutines()[0]).not.toHaveProperty("pushLine");
  const saved = JSON.parse(readFileSync(h.file, "utf8")) as { routines: Array<Record<string, unknown>> };
  saved.routines[0]!.pushLine = { text: "no" };
  writeFileSync(h.file, JSON.stringify(saved));
  expect(h.open().listRoutines()[0]).not.toHaveProperty("pushLine");
});
