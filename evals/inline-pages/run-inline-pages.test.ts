import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { scorePage } from "./run-inline-pages.ts";

const cases = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8")) as Array<{ id: string; page: boolean; text: string; why: string; widget?: string }>;

it("passes the plain trend only on a chart widget: a markdown table, a widget table or words fail it", () => {
  const trend = cases.find((item) => item.id === "plain-trend")!;
  expect(trend.widget).toBe("Chart");
  const chart = { type: "Card", children: [{ type: "Title", value: "Signups" }, { type: "Chart", data: [], series: [] }] };
  const table = { type: "Card", children: [{ type: "Table", children: [{ type: "Table.Row", children: [] }] }] };
  expect(scorePage(trend, ["show_widget"], [], [], [chart]).pass).toBe(true);
  expect(scorePage(trend, [], [], [], []).pass).toBe(false);
  expect(scorePage(trend, ["show_widget"], [], [], [table]).pass).toBe(false);
  expect(scorePage(trend, ["show_html"], [], [{ fit: true }], [chart]).pass).toBe(false);
});

it("still passes a lookup with no page and no widget, and a page case only when checked and shown", () => {
  const lookup = cases.find((item) => item.id === "lookup")!;
  expect(scorePage(lookup, [], [], []).pass).toBe(true);
  const funnel = cases.find((item) => item.id === "funnel-diagram")!;
  expect(scorePage(funnel, ["show_html", "show_html"], ['{"check":true}'], [{ fit: true }]).pass).toBe(true);
  expect(scorePage(funnel, ["show_html"], [], [{ fit: true }]).pass).toBe(false);
});
