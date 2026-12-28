import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { usagePages } from "../testing/usage-pages.ts";
import type { UsageRow } from "../usage-ledger.ts";

const PERIOD = "from=2026-11-01&to=2026-11-30";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-usage-at-once-")); });
afterEach(() => removeTempDir(dataDir));

function writeNovember(turns: number): void {
  const row = (index: number): UsageRow => ({
    at: new Date(Date.UTC(2026, 10, 1) + index * 1_000).toISOString(), botId: "scout", botName: "Scout", threadId: `thread-${index}`, turnId: `turn-${index}`,
    instanceId: "claude", driverKind: "claudeAgent", model: "claude-sonnet-5", input: 10, output: 5, costUsd: 0.01, trigger: { kind: "owner" },
  });
  mkdirSync(join(dataDir, "usage"));
  writeFileSync(join(dataDir, "usage", "2026-11.jsonl"), Array.from({ length: turns }, (_, index) => `${JSON.stringify(row(index))}\n`).join(""));
}

/** Pages whose sums are numbered as they begin. `order` gets a sum's number each time the server turns to it. */
function watched(onRow: (sum: number) => void = () => {}) {
  const order: number[] = [];
  let begun = 0;
  const open = usagePages(dataDir, () => {
    const sum = ++begun;
    return (row) => {
      if (order.at(-1) !== sum) order.push(sum);
      onRow(sum);
      return row;
    };
  });
  return { open, order };
}

describe("several usage pages at once", () => {
  it("adds up for one after the other", async () => {
    writeNovember(4_500);
    const { open, order } = watched();
    const pages = [`/api/usage?${PERIOD}`, `/api/usage/insights?${PERIOD}`, `/api/usage?${PERIOD}&groupBy=model`].map((path) => open(path));
    expect(await Promise.all(pages.map((page) => page.answered))).toEqual([200, 200, 200]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("stops the sum of a page that has gone, and never begins one that still waits", async () => {
    writeNovember(4_500);
    let rows = 0;
    const { open, order } = watched((sum) => {
      if (sum !== 1) return;
      rows += 1;
      reloaded.close();
    });
    const reloaded = open(`/api/usage?${PERIOD}`), left = open(`/api/usage?${PERIOD}`), stays = open(`/api/usage?${PERIOD}`);
    left.close();
    expect(await Promise.all([reloaded, left, stays].map((page) => page.answered))).toEqual([undefined, undefined, 200]);
    expect(rows).toBeLessThanOrEqual(1_000);
    expect(order).toEqual([1, 2]);
  });

  it("doesn't add up for the monthly limit either once the page has gone", async () => {
    writeNovember(10);
    const open = usagePages(dataDir, undefined, () => {
      left.close();
      return { month: "2026-11", monthlyUsd: 100, spentUsd: 5, percent: 5, warnAtPercent: 80, warn: false, exceeded: false };
    });
    const left = open(`/api/usage?${PERIOD}`), stays = open(`/api/usage/insights?${PERIOD}`);
    expect(await Promise.all([left, stays].map((page) => page.answered))).toEqual([undefined, 200]);
  });

  it("goes on after a sum that failed", async () => {
    writeNovember(10);
    const { open } = watched((sum) => { if (sum === 1) throw new Error("unreadable row"); });
    const fails = open(`/api/usage?${PERIOD}`), next = open(`/api/usage?${PERIOD}`);
    await expect(fails.answered).rejects.toThrow("unreadable row");
    expect(await next.answered).toBe(200);
  });

  it("isn't held up by a slow CSV download", async () => {
    writeNovember(4_500);
    const open = usagePages(dataDir);
    const stuck = new Writable({ highWaterMark: 1, write() {} });
    const download = open(`/api/usage.csv?${PERIOD}`, stuck);
    expect(await open(`/api/usage?${PERIOD}`).answered).toBe(200);
    stuck.destroy();
    await download.answered;
  });

  it("fits into the memory one of them needs", async () => {
    writeNovember(40_000);
    const script = `
      import { usagePages } from ${JSON.stringify(new URL("../testing/usage-pages.ts", import.meta.url).href)};
      const open = usagePages(${JSON.stringify(dataDir)});
      const pages = Array.from({ length: 12 }, () => open("/api/usage/traces?${PERIOD}").answered);
      console.log(JSON.stringify(await Promise.all(pages)));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ["--max-old-space-size=160", "--input-type=module", "-e", script]);
    expect(JSON.parse(stdout)).toEqual(Array(12).fill(200));
  }, hostTimeout(60_000));
});
