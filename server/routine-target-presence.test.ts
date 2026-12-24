import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RoutineManager, type RoutineInput } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const NOW = Date.parse("2026-12-09T01:00:00Z");
const every15 = (anchorAt: number): RoutineInput["schedule"] => ({ type: "interval", everyMinutes: 15, anchorAt });

function manager(present: Set<string>) {
  const dir = mkdtempSync(join(tmpdir(), "omb-target-presence-"));
  dirs.push(dir);
  const stateAsked: string[] = [];
  const routines = new RoutineManager({
    file: join(dir, "routines.json"), now: () => NOW,
    botState: (botId) => { stateAsked.push(botId); return present.has(botId) ? "busy" : "missing"; },
    botPresent: (botId) => present.has(botId),
    createTask: () => ({ threadId: "t" }), startTurn: async () => {},
  });
  return { routines, stateAsked };
}

describe("the scheduler's check that a routine's bot is still here", () => {
  it("never asks for the bot's dispatch state (a count of its busy threads) while nothing is due", async () => {
    const present = new Set(["a", "b"]);
    const { routines, stateAsked } = manager(present);
    for (const botId of ["a", "b", "a"]) routines.create({ name: `Every 15 min ${botId}`, prompt: "Check in.", botId, schedule: every15(NOW + 60_000) });
    routines.start();
    routines.stop();
    await routines.tick();
    expect(routines.scheduleReport().nextDueAt).toBe(NOW + 60_000);
    expect(stateAsked).toEqual([]);
  });

  it("still leaves out a routine whose bot is gone", () => {
    const present = new Set(["a", "b"]);
    const { routines } = manager(present);
    routines.create({ name: "Kept", prompt: "Check in.", botId: "a", schedule: every15(NOW + 120_000) });
    routines.create({ name: "Gone", prompt: "Check in.", botId: "b", schedule: every15(NOW + 60_000) });
    expect(routines.scheduleReport().nextDueAt).toBe(NOW + 60_000);
    present.delete("b");
    expect(routines.scheduleReport().nextDueAt).toBe(NOW + 120_000);
  });
});
