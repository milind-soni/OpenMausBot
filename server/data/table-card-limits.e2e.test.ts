import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../../scripts/control-omb.ts";
import type { DataCard, DataPage, DataSheet } from "../../shared/data-surface.ts";

const key = "data-table-card-limits-fixture";
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

async function api<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { origin: fixture.info.url, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  expect(response.ok, JSON.stringify(result)).toBe(true);
  return result as T;
}

beforeAll(async () => {
  fixture = await launchVerificationServer({ OMB_TEST_INTERNAL_CAPABILITY_KEY: key });
  expect(await runControlOmb(["doctor", "--url", fixture.info.url])).toMatchObject({ ok: true });
}, 60_000);

afterAll(async () => { await fixture?.close(); });

async function caller() {
  const { bot } = await api<{ bot: { id: string; threadId: string } }>("POST", "/api/bots", { name: "Table card limits" });
  const { token } = await api<{ token: string }>("POST", "/api/testing/internal-capability", {
    botId: bot.id, threadId: bot.threadId, kind: "data",
  }, { "x-openmausbot-test-capability": key });
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      const { result } = await api<{ result: { isError?: boolean; structuredContent: Record<string, any> } }>("POST", "/api/internal/data/mcp", {
        method: "tools/call", params: { name, arguments: args },
      }, { authorization: `Bearer ${token}` });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return result.structuredContent;
    },
    card: async (id: string): Promise<DataCard> => {
      const { sheet } = await api<{ sheet: DataSheet }>("GET", `/api/bots/${bot.id}/data`);
      return sheet.cards.find((card) => card.id === id)!;
    },
    page: (id: string) => api<DataPage>("POST", `/api/bots/${bot.id}/data/page`, { cardId: id, offset: 0, limit: 10 }),
    exportPath: join(fixture.info.dataDir, "workspaces", bot.id, "result.csv"),
  };
}

it.each([0, 2, 3, 4])("reports whether a %i-row table really exceeds a three-row card", async (count) => {
  const h = await caller();
  const shown = await h.call("data_show", {
    kind: "table", sql: `SELECT range::INTEGER AS amount FROM range(${count}) ORDER BY amount DESC`, limit: 3,
  });
  const truncated = count > 3;
  const kept = Math.min(count, 3);
  expect(Boolean(shown.truncated)).toBe(truncated);
  expect(shown.warnings).toEqual(truncated ? ["The card keeps the first 3 rows."] : []);
  expect(await h.card(shown.id)).toMatchObject({ status: "ready", rowCount: kept, truncated });
  const expected = Array.from({ length: kept }, (_, index) => [count - index - 1]);
  expect(await h.page(shown.id)).toMatchObject({ rowCount: kept, rows: expected });
  const exported = await h.call("data_export", { id: shown.id, format: "csv", path: h.exportPath });
  expect(exported.rowCount).toBe(kept);
  expect(readFileSync(exported.path, "utf8").trim().split(/\r?\n/)).toEqual(["amount", ...expected.map(([amount]) => String(amount))]);
});

it("clears an old truncation warning when an edited card now fits exactly", async () => {
  const h = await caller();
  const initial = await h.call("data_show", { kind: "table", sql: "SELECT * FROM range(4)", limit: 3 });
  expect(initial.truncated).toBe(true);
  const edited = await h.call("data_show", { id: initial.id, sql: "SELECT * FROM range(3)", limit: 3 });
  expect(edited.truncated).toBeUndefined();
  expect(edited.warnings).toEqual([]);
  expect(await h.card(initial.id)).toMatchObject({ status: "ready", rowCount: 3, truncated: false });
  expect((await h.page(initial.id)).rows).toEqual([["0"], ["1"], ["2"]]);
});
