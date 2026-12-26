import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { usageCsv, type UsageRow } from "../usage-ledger.ts";
import { createUsageRoutes, type UsageRouteDeps } from "./usage.ts";

const rows = Array.from({ length: 2_500 }, (_, index): UsageRow => ({
  at: new Date(Date.UTC(2026, 10, 1) + index * 60_000).toISOString(), botId: "scout", botName: "Scout", threadId: `thread-${index}`, instanceId: "claude",
  driverKind: "claudeAgent", model: "claude-sonnet-5", input: 10, output: index, costUsd: 0.01, trigger: { kind: "owner" },
}));

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-usage-csv-"));
  mkdirSync(join(dataDir, "usage"));
  writeFileSync(join(dataDir, "usage", "2026-11.jsonl"), rows.map((row) => JSON.stringify(row) + "\n").join(""));
});
afterEach(() => removeTempDir(dataDir));

/** Downloads November; `closeAfter` closes the download once that many parts have come. */
async function download(closeAfter = Infinity): Promise<string[]> {
  const parts: string[] = [];
  const res = new Writable({
    write(part: Buffer, _encoding, done) {
      parts.push(part.toString("utf8"));
      if (parts.length >= closeAfter) res.destroy();
      done();
    },
  });
  const route = createUsageRoutes({ dataDir, prices: () => null, currency: () => "USD", rowFor: () => (row: UsageRow) => row } as unknown as UsageRouteDeps);
  const url = new URL("http://localhost/api/usage.csv?from=2026-11-01&to=2026-11-30");
  await route({
    req: {} as IncomingMessage, res: Object.assign(res, { writeHead: () => res }) as unknown as ServerResponse, url, path: url.pathname, method: "GET",
    auth: { kind: "owner" } as never, json: () => { throw new Error("no JSON expected"); }, readBody: async () => ({}),
  });
  return parts;
}

it("sends a long record a part at a time, as one file", async () => {
  const parts = await download();
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.join("")).toBe(usageCsv(rows));
});

it("stops quietly when the download is closed halfway", async () => {
  expect(await download(2)).toHaveLength(2);
});
