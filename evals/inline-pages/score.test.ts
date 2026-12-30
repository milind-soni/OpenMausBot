import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { scorePage, type PageCase, type PageTurn, type ToolStep } from "./score.ts";

const cases = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8")) as PageCase[];
const named = (id: string) => cases.find((item) => item.id === id)!;
const turn = (more: Partial<PageTurn> = {}): PageTurn => ({ finished: true, steps: [], pages: [], ...more });

const trend = named("plain-trend"), lookup = named("lookup"), funnel = named("funnel-diagram");
const step = (input: unknown, output: string, ok = true): ToolStep => ({ name: "mcp__agents__show_html", ok, input: JSON.stringify(input, null, 2), output });
const page = "<main>Visit 10,000</main>";
/** A check's answer as an engine keeps it: the picture left out, the words as JSON. */
const passed = (id: string) => step({ html: page, title: "Funnel", check: true }, JSON.stringify([
  { type: "image", source: { type: "base64", media_type: "image/png", data: "[binary content omitted]" } },
  { type: "text", text: `Ready to show: call show_html with check_id "${id}", and leave the page out.\nwidth 728px, contentHeight 420px.` },
], null, 2));
const refused = step({ html: page, title: "Funnel", check: true }, "Not ready to show. The page threw an error.", false);
const shown = (input: unknown) => step(input, 'Shown as app m7. To change it, call show_html again with app_id "m7".');

describe("a request a page does not fit", () => {
  it("passes the plain trend only on a chart widget: a markdown table, a widget table or words fail it", () => {
    expect(trend.widget).toBe("Chart");
    const chart = { type: "Card", children: [{ type: "Title", value: "Signups" }, { type: "Chart", data: [], series: [] }] };
    const table = { type: "Card", children: [{ type: "Table", children: [{ type: "Table.Row", children: [] }] }] };
    expect(scorePage(trend, turn({ widgets: [chart] })).pass).toBe(true);
    expect(scorePage(trend, turn()).pass).toBe(false);
    expect(scorePage(trend, turn({ widgets: [table] })).pass).toBe(false);
    expect(scorePage(trend, turn({ widgets: [chart], pages: [{ fit: true }] })).pass).toBe(false);
  });

  it("passes a lookup with no page and no widget, but never on a turn that did not end", () => {
    expect(scorePage(lookup, turn()).pass).toBe(true);
    expect(scorePage(lookup, turn({ finished: false })).pass).toBe(false);
  });
});

describe("a request for a page", () => {
  const after = (...steps: ToolStep[]) => scorePage(funnel, turn({ steps, pages: [{ fit: true }] }));

  it("passes once the page shown is one that passed its check", () => {
    expect(after(refused, passed("chk_1a2b3c4d"), shown({ check_id: "chk_1a2b3c4d", title: "Funnel" }))).toEqual({ pass: true, shown: true, fit: true, checked: true });
    expect(after(passed("chk_1a2b3c4d"), shown({ html: page, title: "Funnel" })).pass, "the page given again right after it passed").toBe(true);
  });

  it("does not take a refused call, a page that talks of checks, or another page's check for one", () => {
    expect(after(shown({ html: page }), step({ html: page }, "Could not show that page.", false)).checked).toBe(false);
    expect(after(shown({ html: "<script>run({ check: true, check_id: 'chk_1a2b3c4d' })</script>" })).checked).toBe(false);
    expect(after(refused, shown({ html: page })).checked).toBe(false);
    expect(after(passed("chk_1a2b3c4d"), shown({ check_id: "chk_ffffffff" })).checked).toBe(false);
    expect(after(passed("chk_1a2b3c4d"), shown({ check_id: "chk_1a2b3c4d" }), shown({ html: page })).checked).toBe(false);
  });
});
