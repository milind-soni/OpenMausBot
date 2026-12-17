import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { reachedCap, resetUsageTotalsForTests, usageTotals } from "./usage-caps.ts";
import { appendUsage, flushUsageLedger, usageFileFor } from "./usage-ledger.ts";

const io = vi.hoisted(() => ({ limit: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readSync(...args: unknown[]) {
      if (io.limit && Buffer.isBuffer(args[1]) && typeof args[3] === "number") args[3] = Math.min(args[3], io.limit);
      return Reflect.apply(fs.readSync, fs, args);
    },
  };
});

const now = new Date("2026-09-15T12:00:00Z");
const later = (seconds: number) => new Date(now.getTime() + seconds * 1_000);
const row = (seconds: number, costUsd: number) => ({
  at: later(seconds).toISOString(), botId: "bot", botName: "bot", threadId: "thread", instanceId: "fixture", driverKind: "claudeAgent", model: "fixture",
  input: 1_000, output: 500, costUsd, trigger: { kind: "owner" as const },
});
let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-cap-short-read-")); resetUsageTotalsForTests(); });
afterEach(async () => { io.limit = 0; resetUsageTotalsForTests(); await removeTempDir(dataDir); });

async function seed() {
  appendUsage(dataDir, row(-30, 1));
  await flushUsageLedger(dataDir);
  expect(usageTotals(dataDir, now).server.day.usd).toBe(1);
  io.limit = 17;
}

it("counts the complete appended ledger at the first eligible refresh despite short reads", async () => {
  await seed();
  appendUsage(dataDir, row(-20, 2));
  appendUsage(dataDir, row(-10, 3));
  await flushUsageLedger(dataDir);
  const totals = usageTotals(dataDir, later(16));
  expect(totals.server.day).toEqual({ usd: 6, tokens: 4_500 });
  expect(totals.bots.get("bot")!.day).toEqual(totals.server.day);
  expect(reachedCap({ server: { dailyUsd: 5 } }, dataDir, { botId: "bot", personWaiting: false }, later(16), {})).toMatchObject({ id: "server:day:usd", used: 6 });
  expect(usageTotals(dataDir, later(32)).server.day).toEqual(totals.server.day);
});

it("counts complete lines once and leaves an unfinished final row for its next refresh", async () => {
  await seed();
  const complete = JSON.stringify(row(-20, 2)) + "\n";
  const pending = JSON.stringify(row(-10, 4)) + "\n";
  const file = usageFileFor(dataDir, now);
  appendFileSync(file, complete + pending.slice(0, 31));
  expect(usageTotals(dataDir, later(16)).server.day.usd).toBe(3);
  appendFileSync(file, pending.slice(31));
  expect(usageTotals(dataDir, later(32)).server.day).toEqual({ usd: 7, tokens: 4_500 });
  expect(usageTotals(dataDir, later(48)).server.day.usd).toBe(7);
});
