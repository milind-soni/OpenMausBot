// The differential harness of stage (b) (docs/design/threads-in-sqlite.md, section 11): each seed's sequence of Store
// operations (server/testing/registry-diff.ts) runs twice on the same folder, once with thread rows off and once with
// them on, with failures injected into the JSON write at the same steps in both, and into the row write (only in the
// second run, from its own random stream, so the operations stay the same). The JSON-only run is the reference:
//   - the files and memory after every step must be the same in both runs (a row failure never touches the JSON, and
//     never throws to the caller);
//   - after every step whose rows are not stale, the rows equal bots.json and groups.json as they are on disk (unless a
//     save that failed just after its rename left the disk ahead of what the writer knows it wrote, which main does too:
//     memory is rolled back, and the next write with a different text replaces the file), and once
//     a later save has flushed what was owed, they are never stale;
//   - a verifier pass every so often finds nothing (no false alarm), and restarts trust or rebuild the rows.
// OMB_ROWS_DIFF_SEEDS=N runs N seeds (a nightly run); failures print the seed.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { textsOfFile } from "./bots-text.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { activeThreadRows } from "./registry-dual.ts";
import { rowFaults } from "./registry-rows.ts";
import { BOT_PERSISTENCE, ROOM_PERSISTENCE } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import { Store } from "./store.ts";
import { installRegistryFaults } from "./testing/registry-faults.ts";
import { driveRegistry, pinRegistryClock, REGISTRY_SELECTION, registryDigest, seededRandom, seedRegistry, type RegistrySubject } from "./testing/registry-diff.ts";

const SEEDS = Array.from({ length: Number(process.env.OMB_ROWS_DIFF_SEEDS) || 10 }, (_, i) => 1000 + i * 7919);
const STEPS = Number(process.env.OMB_ROWS_DIFF_STEPS) || 300;
const ROW_FAILING = 0.12;

type Rows = Map<string, string>;

/** Every row as owner/thread -> [seq order index, record], and the same from the files on disk. */
function rowsOnDisk(): Rows {
  const db = new DatabaseSync(join(DATA_DIR, "registry.db"), { readOnly: true });
  try {
    const out: Rows = new Map(), at = new Map<string, number>();
    for (const row of db.prepare("SELECT owner_kind, owner_id, thread_id, record FROM threads ORDER BY owner_kind, owner_id, seq").all() as { owner_kind: string; owner_id: string; thread_id: string; record: string }[]) {
      const owner = `${row.owner_kind}:${row.owner_id}`, index = at.get(owner) ?? 0;
      at.set(owner, index + 1);
      out.set(`${owner}/${row.thread_id}`, `${index} ${row.record}`);
    }
    return out;
  } finally {
    db.close();
  }
}

function rowsOfFiles(skip: (owner: string) => boolean): Rows {
  const out: Rows = new Map();
  for (const [file, kind, persistence] of [["bots.json", "bot", BOT_PERSISTENCE], ["groups.json", "group", ROOM_PERSISTENCE]] as const) {
    const owners = new Set<string>();
    for (const owner of textsOfFile(readFileSync(join(DATA_DIR, file), "utf8"), persistence as never)) {
      const key = `${kind}:${owner.id}`;
      if (owners.has(key) || skip(key)) continue;
      owners.add(key);
      let index = 0;
      const ids = new Set<string>();
      owner.ids?.forEach((id, i) => { if (id && !ids.has(id)) { ids.add(id); out.set(`${key}/${id}`, `${index++} ${owner.tasks![i]}`); } });
    }
  }
  return out;
}

function firstDifference(a: Rows, b: Rows): string | null {
  for (const [key, value] of a) if (b.get(key) !== value) return `${key}: rows ${value.slice(0, 80)} / file ${b.get(key)?.slice(0, 80) ?? "absent"}`;
  for (const key of b.keys()) if (!a.has(key)) return `${key}: no row`;
  return null;
}

function run(seed: number, rows: boolean): { lines: string[]; stats: { rowFailures: number; staleSteps: number; checked: number; passes: number; diskAhead: number } } {
  activeThreadRows()?.retire();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  const clock = pinRegistryClock();
  const lines: string[] = [];
  const faults = seededRandom(seed ^ 0x5eed);
  const stats = { rowFailures: 0, staleSteps: 0, checked: 0, passes: 0, diskAhead: 0 };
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
      if (!rows) return;
      const registry = activeThreadRows()!;
      // The step's saves are one row transaction, committed in the next turn: here.
      registry.flushRows();
      // A restart whose rebuild met an injected failure waits for its retry (a minute later in the server): now here.
      if (registry.health().state === "failed") { registry.rows.start(); registry.rows.finishWork(); }
      const health = registry.health();
      expect(health.state, `seed ${seed} step ${index} ${op}`).toBe("ready");
      const ahead = (["bots", "groups"] as const).some((file) => readFileSync(join(DATA_DIR, `${file}.json`), "utf8") !== registry.writtenText(file));
      if (ahead) stats.diskAhead++;
      else if (health.stale) stats.staleSteps++;
      else {
        const held = registry.rows.held;
        const difference = firstDifference(rowsOnDisk(), rowsOfFiles((owner) => Boolean(held.get(owner)?.base)));
        expect(difference, `seed ${seed} step ${index} ${op}: the rows differ from the files`).toBeNull();
        stats.checked++;
      }
      if (index % 50 === 49) {
        const counts = registry.verifier.runPass();
        stats.passes++;
        expect({ mismatches: counts.mismatches, missing: counts.missing, extra: counts.extra, order: counts.order }, `seed ${seed} step ${index}: a verifier pass found a difference`).toEqual({ mismatches: 0, missing: 0, extra: 0, order: 0 });
      }
      // The next step's row write fails now and then, at a random point of its transaction.
      if (faults.chance(ROW_FAILING)) { rowFaults.failNext = faults.pick(["begin", "write", "commit"] as const)!; stats.rowFailures++; }
      else rowFaults.failNext = null;
    }, () => clock.tick());
    rowFaults.failNext = null;
    flushLaterSaves();
    lines.push(`flushed ${registryDigest(DATA_DIR, subject.store)}`);
    if (rows) {
      // One more save flushes whatever a failed row write left owed.
      const bot = subject.store.bots[0]!, room = subject.store.groups.find((group) => !group.dm && group.tasks?.length)!;
      subject.store.renameTask(bot.id, bot.tasks![0]!.threadId, "The last save");
      subject.store.patchGroupTask(room.id, room.tasks![0]!.threadId, { title: "The last room save" });
      const registry = activeThreadRows()!;
      registry.flushRows();
      expect(registry.health().stale).toBe(false);
      expect(firstDifference(rowsOnDisk(), rowsOfFiles((owner) => Boolean(registry.rows.held.get(owner)?.base)))).toBeNull();
    }
  } finally {
    rowFaults.failNext = null;
    clock.restore();
  }
  return { lines, stats };
}

describe("thread rows against the JSON alone, over long random sequences with failures in both writes", () => {
  let uninstall = () => {};
  const env = { rows: process.env.OMB_THREAD_ROWS, check: process.env.OMB_THREAD_ROWS_CHECK };
  beforeAll(() => { uninstall = installRegistryFaults(); });
  afterAll(() => {
    uninstall();
    for (const [key, value] of [["OMB_THREAD_ROWS", env.rows], ["OMB_THREAD_ROWS_CHECK", env.check]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  afterEach(() => { flushLaterSaves(); activeThreadRows()?.retire(); });

  const totals = { rowFailures: 0, staleSteps: 0, checked: 0, passes: 0, diskAhead: 0 };
  for (const seed of SEEDS) {
    it(`seed ${seed}: ${STEPS} steps`, () => {
      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        process.env.OMB_THREAD_ROWS = "off";
        const reference = run(seed, false);
        process.env.OMB_THREAD_ROWS = "shadow";
        process.env.OMB_THREAD_ROWS_CHECK = "1";
        const dual = run(seed, true);
        const first = dual.lines.findIndex((line, index) => line !== reference.lines[index]);
        expect(first === -1 ? null : { seed, step: first, jsonOnly: reference.lines[first], withRows: dual.lines[first] }).toBeNull();
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += dual.stats[key];
      } finally {
        log.mockRestore();
      }
    }, 120_000);
  }

  it("went through what it is meant to: row failures, stale steps that caught up, checked steps and verifier passes", () => {
    expect(totals.rowFailures).toBeGreaterThan(SEEDS.length * STEPS * ROW_FAILING * 0.5);
    expect(totals.staleSteps).toBeGreaterThan(0);
    expect(totals.checked).toBeGreaterThan(SEEDS.length * STEPS * 0.5);
    expect(totals.passes).toBeGreaterThanOrEqual(SEEDS.length * Math.floor(STEPS / 50));
  });
});
