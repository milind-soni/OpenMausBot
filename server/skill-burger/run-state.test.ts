import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createRunStates } from "./run-state.ts";
import type { HandedType, RunState } from "./runner.ts";

const DAY = 24 * 60 * 60_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "burger-run-state-"));
  dirs.push(dir);
  let at = Date.now();
  const states = createRunStates(dir, () => at);
  const state = (id: string, type: HandedType): RunState => ({
    id, name: "files-new-support-email", botId: "bot-1", threadId: "t1", sha256: "x",
    workflow: { version: 1, summary: "Files new support email", args: {}, steps: [] }, args: {}, results: {},
    waiting: { step: "s2", type }, createdAt: at,
  });
  return { dir, states, state, later: (ms: number) => { at += ms; } };
}

describe("paused Skill Burger runs", () => {
  it("keeps a run stopped at a failed step resumable for a week, so it can go on from that step days later", () => {
    const { states, state, later } = setup();
    states.save(state("00000000-0000-4000-8000-000000000001", "failed"));
    later(3 * DAY);
    expect(states.take("00000000-0000-4000-8000-000000000001", "another-bot")).toBeNull();
    expect(states.take("00000000-0000-4000-8000-000000000001", "bot-1")).toMatchObject({ waiting: { step: "s2", type: "failed" } });
    expect(states.take("00000000-0000-4000-8000-000000000001", "bot-1")).toBeNull();
  });

  it("still ends a failed run after a week, and any other pause after a day", () => {
    const { states, state, later } = setup();
    states.save(state("00000000-0000-4000-8000-000000000002", "failed"));
    states.save(state("00000000-0000-4000-8000-000000000003", "ai_step"));
    later(DAY + 1);
    expect(states.take("00000000-0000-4000-8000-000000000003", "bot-1")).toBeNull();
    later(6 * DAY);
    expect(states.take("00000000-0000-4000-8000-000000000002", "bot-1")).toBeNull();
  });

  it("sweeps a day-old pause from disk but keeps a failed run's file until its week is up", () => {
    const { dir, states, state, later } = setup();
    states.save(state("00000000-0000-4000-8000-000000000004", "failed"));
    states.save(state("00000000-0000-4000-8000-000000000005", "decide"));
    later(2 * DAY);
    states.save(state("00000000-0000-4000-8000-000000000006", "ai_step"));
    expect(existsSync(join(dir, "00000000-0000-4000-8000-000000000005.json"))).toBe(false);
    expect(existsSync(join(dir, "00000000-0000-4000-8000-000000000004.json"))).toBe(true);
    later(6 * DAY);
    states.save(state("00000000-0000-4000-8000-000000000007", "ai_step"));
    expect(existsSync(join(dir, "00000000-0000-4000-8000-000000000004.json"))).toBe(false);
  });
});
