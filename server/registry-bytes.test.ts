// Stage (a) of docs/design/threads-in-sqlite.md changes how the Store names its registry writes, never what it writes.
// This drives long seeded sequences of thread operations (server/testing/registry-diff.ts) and compares bots.json and
// groups.json after every step with a golden recorded by the Store of main before the change (31a2ba865), byte for
// byte (by digest), and the Store's bots and rooms in memory, so a save that fails (at each point of the atomic write,
// server/testing/registry-faults.ts) must leave memory exactly as main's rollback does. Time and ids are pinned, so a
// recording is the same on every run and machine.
// Stage (b) runs every seed a second time with thread rows on (registry-dual.ts, started as the server starts them, with
// the test checks in trace mode): the rows must never change a byte of the files, nor what a failed save leaves in
// memory; and two seeds with rows switched off, the plain JsonRegistry.
// Re-record only when a change of the bytes is the point of the PR, from the commit before it:
//   OMB_RECORD_REGISTRY_GOLDEN=1 pnpm vitest run server/registry-bytes.test.ts
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeThreadRows } from "./registry-dual.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { installRegistryFaults } from "./testing/registry-faults.ts";
import { driveRegistry, pinRegistryClock, REGISTRY_SELECTION, registryDigest, seededRandom, seedRegistry, type RegistrySubject } from "./testing/registry-diff.ts";

const GOLDEN = new URL("./testing/goldens/registry-bytes.json", import.meta.url);
const RECORD = process.env.OMB_RECORD_REGISTRY_GOLDEN === "1";
const SEEDS = [1, 7, 42, 2026, 31337, 90210];
const STEPS = 400;

type Golden = Record<string, string[]>;
const golden: Golden = !RECORD && existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, "utf8")) : {};
const recorded: Golden = {};

function run(seed: number, rows = false): string[] {
  activeThreadRows()?.retire();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  const clock = pinRegistryClock();
  const lines: string[] = [];
  try {
    const rng = seededRandom(seed);
    const open = () => {
      const store = new Store(REGISTRY_SELECTION);
      if (rows) activeThreadRows()!.startNow();
      return store;
    };
    const subject: RegistrySubject = { store: open(), restart() { this.store = open(); } };
    seedRegistry(subject.store, rng);
    lines.push(`seed ${registryDigest(DATA_DIR, subject.store)}`);
    driveRegistry(subject, rng, STEPS, ({ index, op, threw }) => {
      lines.push(`${index} ${op} ${threw ?? "ok"} ${registryDigest(DATA_DIR, subject.store)}`);
      if (rows) activeThreadRows()!.flushRows(); // the step's row transaction, as the next turn commits it (with check 1)
    }, () => clock.tick());
    flushLaterSaves();
    lines.push(`flushed ${registryDigest(DATA_DIR, subject.store)}`);
    // A digest that held the throwaway home's path would differ on every run.
    for (const name of ["bots.json", "groups.json"]) expect(readFileSync(`${DATA_DIR}/${name}`, "utf8")).not.toContain(DATA_DIR);
    if (rows) expect(activeThreadRows()!.health(), "the rows ran beside every step").toMatchObject({ state: "ready", writeFailures: 0 });
  } finally {
    clock.restore();
  }
  return lines;
}

describe("the registry files are byte for byte what main writes", () => {
  let uninstall = () => {};
  beforeAll(() => { uninstall = installRegistryFaults(); });
  afterAll(() => uninstall());
  afterEach(() => flushLaterSaves());

  for (const seed of SEEDS) {
    it(`seed ${seed}: ${STEPS} steps of thread, room, usage, batch and failed-save operations`, () => {
      const lines = run(seed);
      if (RECORD) { recorded[seed] = lines; writeFileSync(GOLDEN, `${JSON.stringify(recorded, null, 1)}\n`); return; }
      const expected = golden[seed];
      expect(expected, "no golden for this seed: record it from main (see the header)").toBeDefined();
      const first = lines.findIndex((line, index) => line !== expected![index]);
      expect(first === -1 ? null : { step: first, main: expected![first], now: lines[first] }).toBeNull();
      expect(lines.length).toBe(expected!.length);
    });
  }

  for (const seed of RECORD ? [] : SEEDS) {
    it(`seed ${seed} with thread rows on: the same bytes and the same memory after every step`, () => {
      const was = { rows: process.env.OMB_THREAD_ROWS, check: process.env.OMB_THREAD_ROWS_CHECK };
      process.env.OMB_THREAD_ROWS = "shadow";
      process.env.OMB_THREAD_ROWS_CHECK = "trace"; // both checks, with each traced field recording the line that set it
      try {
        const lines = run(seed, true);
        const expected = golden[seed]!;
        const first = lines.findIndex((line, index) => line !== expected[index]);
        expect(first === -1 ? null : { step: first, main: expected[first], now: lines[first] }).toBeNull();
        expect(lines.length).toBe(expected.length);
      } finally {
        for (const [key, value] of [["OMB_THREAD_ROWS", was.rows], ["OMB_THREAD_ROWS_CHECK", was.check]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
        activeThreadRows()?.retire();
      }
    });
  }

  for (const seed of RECORD ? [] : SEEDS.slice(0, 2)) {
    it(`seed ${seed} with thread rows switched off (today's JsonRegistry alone): the same bytes`, () => {
      const was = process.env.OMB_THREAD_ROWS;
      process.env.OMB_THREAD_ROWS = "off";
      try {
        const lines = run(seed);
        expect(activeThreadRows(), "no rows registry at all").toBeNull();
        const expected = golden[seed]!;
        const first = lines.findIndex((line, index) => line !== expected[index]);
        expect(first === -1 ? null : { step: first, main: expected[first], now: lines[first] }).toBeNull();
      } finally {
        if (was === undefined) delete process.env.OMB_THREAD_ROWS; else process.env.OMB_THREAD_ROWS = was;
      }
    });
  }

  it("ran through the paths it is meant to: every operation, rollbacks and restarts", () => {
    const all = Object.values(RECORD ? recorded : golden).flat();
    for (const op of ["create", "fork", "delete", "delete-many", "usage", "batch", "flush-later", "activity", "room-create", "room-fork", "room-delete", "room-patch",
      "surface", "clear-surfaces", "cwd", "room-cwd", "restart"]) {
      expect(all.some((line) => line.split(" ")[1]?.split(/[.:]/)[0] === op), op).toBe(true);
    }
    for (const point of ["write", "open", "fsync", "rename", "renamed"]) {
      expect(all.filter((line) => line.includes(`:fail-${point} `) && !line.includes(" ok ")).length, `saves failed at ${point} that rolled back`).toBeGreaterThan(5);
    }
  });
});
