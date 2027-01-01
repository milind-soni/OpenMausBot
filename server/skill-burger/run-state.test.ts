import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  return { dir, states, state, now: () => at, later: (ms: number) => { at += ms; } };
}

describe("paused Skill Burger runs", () => {
  it("keeps a live claim exclusive across stores and recovers an abandoned hand-off exactly once", () => {
    const { dir, states, state, now } = setup();
    const saved = state(randomUUID(), "teammates");
    saved.delegation = { step: "s2", round: 1, who: {}, replies: {}, requests: [{ part: "A", name: "A", botId: "a", requestId: "r1" }] };
    states.save(saved);
    const bytes = readFileSync(join(dir, `${saved.id}.json`));
    expect(states.claim(saved.id, saved.botId)?.state).toEqual(saved);
    const other = createRunStates(dir, now);
    expect(other.claim(saved.id, saved.botId)).toBeNull();
    expect(other.waitingIn("t1", ["r1"])).toBeNull();
    const names = readdirSync(dir);
    expect(names).toEqual([expect.stringMatching(/\.lease\.0\.p\.\d+\.[a-f0-9]+\.\d+\.[a-f0-9]+$/)]);
    expect(readFileSync(join(dir, names[0]!))).toEqual(bytes);
    const restarted = createRunStates(dir, now, { ownerId: "feed" });
    expect(restarted.waitingIn("t1", ["r1"])).toEqual(saved);
    const lease = restarted.claim(saved.id, saved.botId)!;
    expect(restarted.claim(saved.id, saved.botId)).toBeNull();
    lease.commit();
    lease.release();
    expect(states.recover()).toBe(0);
    expect(states.claim(saved.id, saved.botId)).toBeNull();
  });

  it("reclaims a dead or expired owner and fences out the former writer", () => {
    const { dir, state, now, later } = setup();
    const saved = state(randomUUID(), "ai_step");
    const first = createRunStates(dir, now, { pid: 101, leaseTtlMs: 10 });
    const abandoned = first.saveClaimed(saved);
    let alive = true;
    const second = createRunStates(dir, now, { pid: 102, isAlive: (pid) => pid === 101 && alive, leaseTtlMs: 10 });
    expect(second.claim(saved.id, saved.botId)).toBeNull();
    alive = false;
    expect(second.recover()).toBe(1);
    expect(second.recover()).toBe(0);
    const held = second.claim(saved.id, saved.botId)!;
    expect(held.state).toEqual(saved);
    expect(() => abandoned.checkpoint(saved)).toThrow();
    later(10);
    expect(() => held.replaceClaimed(saved)).toThrow("Run lease lost");
    expect(() => held.saveNext(saved)).toThrow("Run lease lost");
    const recovered = second.claim(saved.id, saved.botId)!;
    expect(second.claim(saved.id, saved.botId)).toBeNull();
    held.release();
    recovered.commit();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("restores an expired lease when the owner cannot commit and nobody has reclaimed it", () => {
    const { dir, state, now, later } = setup();
    const saved = state(randomUUID(), "ai_step");
    const runs = createRunStates(dir, now, { leaseTtlMs: 10 });
    const lease = runs.saveClaimed(saved);
    later(10);
    expect(() => lease.commit()).toThrow("Run lease lost");
    lease.release();
    expect(readdirSync(dir)).toEqual([`${saved.id}.json`]);
    expect(runs.take(saved.id, saved.botId)).toEqual(saved);
  });

  it("finishes publishing the next pause if the clock ticks just after the write", () => {
    const { dir, states, state, now } = setup();
    const saved = state(randomUUID(), "ai_step");
    const next = state(saved.id, "decide");
    const path = join(dir, `${saved.id}.json`);
    const runs = createRunStates(dir, () => existsSync(path) ? now() + 1 : now(), { leaseTtlMs: 1 });
    const lease = runs.saveClaimed(saved);
    lease.saveNext(next);
    lease.commit();
    expect(readdirSync(dir)).toEqual([`${saved.id}.json`]);
    expect(states.take(saved.id, saved.botId)).toEqual(next);
  });

  it("prefers a published next pause even if its previous lease survives the write", () => {
    const { dir, states, state, now } = setup();
    const old = state(randomUUID(), "ai_step");
    const next = state(old.id, "decide");
    const lease = states.saveClaimed(old);
    const path = join(dir, readdirSync(dir)[0]!);
    const bytes = readFileSync(path);
    lease.saveNext(next);
    writeFileSync(path, bytes);
    const restart = createRunStates(dir, now, { ownerId: "aa" });
    expect(restart.take(old.id, old.botId)).toEqual(next);
    expect(states.recover()).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("restores the highest sequence, preferring an executing checkpoint on a tie", () => {
    const { dir, states, state, now } = setup();
    const old = state(randomUUID(), "ai_step");
    const lease = states.saveClaimed(old);
    lease.checkpoint(state(old.id, "failed"));
    lease.replaceClaimed(state(old.id, "review"));
    const latest = state(old.id, "teammates");
    lease.checkpoint(latest);
    expect(lease.phase).toBe("x");
    expect(lease.state).toEqual(latest);
    const [name] = readdirSync(dir);
    expect(name).toContain(".lease.3.x.");
    for (const previous of ["2.x", "3.p"]) writeFileSync(join(dir, name!.replace("3.x", previous)), JSON.stringify(old));
    const restart = createRunStates(dir, now, { ownerId: "aa" });
    expect(restart.take(old.id, old.botId)).toEqual(latest);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never promotes an older lease beside a live one or overwrites a newer pause on release", () => {
    const { dir, states, state, now } = setup();
    const old = state(randomUUID(), "ai_step");
    const live = states.saveClaimed(old);
    writeFileSync(join(dir, `${old.id}.lease.0.p.13.ab.1.aa`), JSON.stringify(old));
    expect(states.claim(old.id, old.botId)).toBeNull();
    const next = state(old.id, "review");
    states.save(next);
    live.release();
    live.release();
    live.commit();
    expect(createRunStates(dir, now).take(old.id, old.botId)).toEqual(next);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("removes a malformed pause on claim", () => {
    const { dir, states } = setup();
    const id = randomUUID();
    writeFileSync(join(dir, `${id}.json`), "{");
    expect(states.claim(id, "bot-1")).toBeNull();
    expect(states.has(id)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("discards expired and damaged leases and sweeps only run files", () => {
    const { dir, states, state, later, now } = setup();
    const stale = states.saveClaimed(state(randomUUID(), "ai_step"));
    const other = ["history.json", "seal.key", "not-a-run.json", `${randomUUID()}.json.123.tmp`];
    for (const name of other) writeFileSync(join(dir, name), "keep");
    later(DAY + 1);
    writeFileSync(join(dir, `${randomUUID()}.lease.1.x.13.ab.1.aa`), "{");
    const id = randomUUID();
    writeFileSync(join(dir, `${id}.lease.1.x.13.ab.1.aa`), JSON.stringify({ id, botId: "bot-1", createdAt: now() }));
    states.sweep();
    expect(readdirSync(dir).sort()).toEqual(other.sort());
    expect(states.claim(stale.state.id, "bot-1")).toBeNull();
  });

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
