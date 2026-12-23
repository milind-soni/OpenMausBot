import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { HOME_WIDGET_ID, HOME_WIDGET_LIMITS } from "../../shared/home-widget.ts";
import type { WidgetRoot } from "../../shared/widget.ts";
import { homeWidgetsFile, HomeWidgetStore, NO_SUCH_HOME_WIDGET } from "./store.ts";

const root = (value: string): WidgetRoot => ({ type: "Card", id: "n0", children: [{ type: "Text", id: "n1", value }] });
const pin = (store: HomeWidgetStore, botId: string, id?: string, value = "1") =>
  store.pin({ botId, threadId: `t-${botId}`, title: "Score", size: "small", root: root(value), ...(id ? { id } : {}) }, 1000);
const dir = () => mkdtempSync(join(tmpdir(), "omb-home-widgets-"));

describe("home widgets store", () => {
  it("pins, re-pins in place keeping its chat, and reads back from the file", () => {
    const data = dir();
    const store = new HomeWidgetStore(data);
    const made = pin(store, "b1");
    if (!made.ok) throw new Error(made.error);
    expect(made.created).toBe(true);
    expect(made.widget.id).toMatch(HOME_WIDGET_ID);
    expect(made.widget.id).toHaveLength(18);
    const again = store.pin({ id: made.widget.id, botId: "b1", threadId: "routine-run", title: "Score now", size: "medium", root: root("2") }, 2000);
    expect(again).toMatchObject({ ok: true, created: false, widget: { id: made.widget.id, threadId: "t-b1", title: "Score now", size: "medium", createdAt: 1000, updatedAt: 2000 } });
    expect(new HomeWidgetStore(data).list()).toEqual([{ ...made.widget, title: "Score now", size: "medium", root: root("2"), updatedAt: 2000 }]);
  });

  it("lets a bot replace only its own widget", () => {
    const store = new HomeWidgetStore(dir());
    const made = pin(store, "b1");
    if (!made.ok) throw new Error(made.error);
    expect(pin(store, "b2", made.widget.id)).toEqual({ ok: false, status: 404, error: NO_SUCH_HOME_WIDGET });
    expect(pin(store, "b1", "hwmissing00")).toEqual({ ok: false, status: 404, error: NO_SUCH_HOME_WIDGET });
  });

  it("refuses past the per-bot and total limits, and a re-pin still goes through", () => {
    const store = new HomeWidgetStore(dir());
    const first = pin(store, "b0");
    for (let n = 1; n < HOME_WIDGET_LIMITS.perBot; n += 1) pin(store, "b0");
    expect(pin(store, "b0")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("unpin one with unpin_widget") });
    if (!first.ok) throw new Error(first.error);
    expect(pin(store, "b0", first.widget.id).ok).toBe(true);
    for (let n = HOME_WIDGET_LIMITS.perBot; n < HOME_WIDGET_LIMITS.total; n += 1) pin(store, `b${n}`);
    expect(store.list()).toHaveLength(HOME_WIDGET_LIMITS.total);
    expect(pin(store, "fresh")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining(`${HOME_WIDGET_LIMITS.total} pinned widgets`) });
  });

  it("removes one, and every widget of a deleted bot", () => {
    const store = new HomeWidgetStore(dir());
    const a = pin(store, "b1"), b = pin(store, "b1"), c = pin(store, "b2");
    if (!a.ok || !b.ok || !c.ok) throw new Error("pin failed");
    expect(store.remove(a.widget.id)?.id).toBe(a.widget.id);
    expect(store.remove(a.widget.id)).toBeNull();
    expect(store.removeForBot("b1")).toEqual([b.widget.id]);
    expect(store.removeForBot("b1")).toEqual([]);
    expect(store.list().map((widget) => widget.id)).toEqual([c.widget.id]);
  });

  it("skips records it can't read, and never writes over a file it can't parse", () => {
    const tolerant = dir();
    writeFileSync(homeWidgetsFile(tolerant), JSON.stringify({ version: 1, widgets: [{ id: "bad" }, { id: "hwabcdef12", botId: "b", threadId: "t", title: "T", size: "small", root: root("x") }] }));
    expect(new HomeWidgetStore(tolerant).list().map((widget) => widget.id)).toEqual(["hwabcdef12"]);

    const broken = dir();
    writeFileSync(homeWidgetsFile(broken), "{not json");
    const store = new HomeWidgetStore(broken);
    expect(store.readable).toBe(false);
    expect(() => pin(store, "b1")).toThrow(/can't be read/);
    expect(readFileSync(homeWidgetsFile(broken), "utf8")).toBe("{not json");
  });
});
