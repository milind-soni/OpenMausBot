import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs, EVENTS_DIR, NATIVE_DIR } from "./config.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { appendNative, flushNativeLog } from "./drivers/native.ts";
import { EventBus } from "./harness/bus.ts";
import { appendThreadLog, bindThreadLogCapProvider, capThreadLog, currentThreadLogCap, forgetThreadLogSize, removeThreadLog } from "./thread-log-rotation.ts";
import { readThreadEvents } from "./thread-events.ts";

const THREAD = "t-rotate";
const stamp = (i: number) => `2026-01-01T00:00:${String(i).padStart(4, "0")}.000Z`;
const log = (i: number) =>
  JSON.stringify({ eventId: `ev-${i}`, provider: "fake", threadId: THREAD, createdAt: stamp(i), type: "turn.started" }) + "\n";
const busEvent = (i: number): RuntimeEvent =>
  ({
    eventId: `ev-${i}`,
    provider: "fake",
    threadId: THREAD,
    createdAt: stamp(i),
    type: "turn.started",
  }) as RuntimeEvent;

function writeLines(dir: string, count: number) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${THREAD}.ndjson`), Array.from({ length: count }, (_, i) => log(i)).join(""));
}

function linesOf(dir: string): string[] {
  return readFileSync(join(dir, `${THREAD}.ndjson`), "utf8").split("\n").filter(Boolean);
}

describe("thread log rotation", () => {
  beforeEach(() => {
    rmSync(EVENTS_DIR, { recursive: true, force: true });
    rmSync(NATIVE_DIR, { recursive: true, force: true });
    forgetThreadLogSize(join(EVENTS_DIR, `${THREAD}.ndjson`));
    forgetThreadLogSize(join(NATIVE_DIR, `${THREAD}.ndjson`));
    ensureDirs();
  });
  afterEach(() => bindThreadLogCapProvider(() => null));

  it("is off until a cap is configured", async () => {
    writeLines(EVENTS_DIR, 50);
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    const before = readFileSync(file, "utf8");
    expect(currentThreadLogCap()).toBeNull();
    await capThreadLog(file, null);
    await capThreadLog(join(EVENTS_DIR, "missing.ndjson"), 100);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("leaves a log at or under the cap untouched", async () => {
    writeLines(EVENTS_DIR, 3);
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    const before = readFileSync(file, "utf8");
    await capThreadLog(file, before.length);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("trims an over-cap log to the newest half on line boundaries", async () => {
    writeLines(EVENTS_DIR, 80);
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    const original = linesOf(EVENTS_DIR);
    await capThreadLog(file, 2000);
    const kept = linesOf(EVENTS_DIR);
    expect(statSync(file).size).toBeLessThanOrEqual(2000);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(original.length);
    expect(original.slice(-kept.length)).toEqual(kept);
  });

  it("keeps the inspector tail working across a mid-turn rotation", async () => {
    writeLines(EVENTS_DIR, 120);
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    await capThreadLog(file, 2000);
    appendFileSync(file, log(1000) + log(1001));
    const linesNow = linesOf(EVENTS_DIR);
    await flushNativeLog(THREAD);
    const page = readThreadEvents({ eventsDir: EVENTS_DIR, nativeDir: NATIVE_DIR, threadId: THREAD, limit: 5 });
    expect(page.total.runtime).toBe(linesNow.length);
    const ids = page.entries.map((entry) => (entry.kind === "runtime" ? entry.data.eventId : ""));
    expect(ids.slice(-2)).toEqual(["ev-1000", "ev-1001"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("leaves one file, so delete and retention cleanup cannot orphan a fragment", async () => {
    writeLines(EVENTS_DIR, 40);
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    await capThreadLog(file, 500);
    expect(readdirSync(EVENTS_DIR)).toEqual([`${THREAD}.ndjson`]);
    unlinkSync(file);
    expect(readdirSync(EVENTS_DIR)).toEqual([]);
  });

  it("the bus caps its canonical log after appending", async () => {
    bindThreadLogCapProvider(() => 900);
    const bus = new EventBus();
    for (let i = 0; i < 30; i++) bus.publish(busEvent(i));
    await bus.flush();
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    const lines = linesOf(EVENTS_DIR);
    expect(statSync(file).size).toBeLessThanOrEqual(900);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(30);
    expect(lines.at(-1)).toContain('"ev-29"');
    expect(readFileSync(file, "utf8")).not.toContain('"eventId":"ev-0"');
  });

  it("does not bring back a log deleted at any moment of an append and its trim", async () => {
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    bindThreadLogCapProvider(() => 2000);
    for (let ticks = 0; ticks < 40; ticks++) {
      writeLines(EVENTS_DIR, 80);
      forgetThreadLogSize(file);
      const written = appendThreadLog(file, log(81));
      for (let tick = 0; tick < ticks; tick++) await nextTick();
      removeThreadLog(file);
      await written;
      expect(readdirSync(EVENTS_DIR), `deleted after ${ticks} ticks`).toEqual([]);
    }
  });

  it("a write that fails because its log was deleted meanwhile is no failure, and any other one is", async () => {
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    const refused = Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM" });
    await expect(appendThreadLog(file, log(0), async () => {
      removeThreadLog(file);
      throw refused;
    })).resolves.toBeUndefined();
    await expect(appendThreadLog(file, log(0), async () => { throw refused; })).rejects.toBe(refused);
  });

  it("the native tee caps its log after appending", async () => {
    bindThreadLogCapProvider(() => 400);
    for (let i = 0; i < 12; i++) {
      appendNative(THREAD, { dir: "in", source: "test", msg: { i } });
      await flushNativeLog(THREAD);
    }
    const file = join(NATIVE_DIR, `${THREAD}.ndjson`);
    const lines = linesOf(NATIVE_DIR);
    expect(statSync(file).size).toBeLessThanOrEqual(400);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(12);
    expect(lines.at(-1)).toContain('"i":11');
    expect(readFileSync(file, "utf8")).not.toContain('"i":0,');
  });

  it("tracks appended bytes without redundant stat calls until the cap is crossed", async () => {
    const file = join(EVENTS_DIR, `${THREAD}-tracked.ndjson`);
    const chunk = log(0);
    writeFileSync(file, chunk);
    forgetThreadLogSize(file);
    await capThreadLog(file, 400, Buffer.byteLength(chunk));
    for (let i = 1; i < 12; i++) {
      const next = log(i);
      appendFileSync(file, next);
      await capThreadLog(file, 400, Buffer.byteLength(next));
    }
    expect(statSync(file).size).toBeLessThanOrEqual(400);
    expect(readFileSync(file, "utf8")).toContain('"ev-11"');
    forgetThreadLogSize(file);
  });

  it("invalidates cached size when EventBus append throws after a partial write", async () => {
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    const cap = 550;
    bindThreadLogCapProvider(() => cap);
    let failOnce = false;
    const bus = new EventBus(async (target, data, options) => {
      if (failOnce) {
        failOnce = false;
        appendFileSync(target, data.repeat(3), options);
        throw new Error("simulated partial write failure");
      }
      appendFileSync(target, data, options);
    });
    forgetThreadLogSize(file);
    // First event seeds the cache well below the cap (122 bytes).
    bus.publish(busEvent(0));
    await bus.flush();
    expect(statSync(file).size).toBeLessThan(cap);
    // Second batch writes 366 bytes then throws (actual=488, stale cache=122).
    failOnce = true;
    bus.publish(busEvent(1));
    await bus.flush();
    // Third event (+ warning, ~322 bytes) pushes actual past cap (~810) while stale cache stays <= 550.
    bus.publish(busEvent(2));
    await bus.flush();
    expect(statSync(file).size).toBeLessThanOrEqual(cap);
    expect(readFileSync(file, "utf8")).toContain('"ev-2"');
    forgetThreadLogSize(file);
  });
});
