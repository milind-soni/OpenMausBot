import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BotAccessLevel } from "../../shared/bot-access.ts";
import type { HomeWidget } from "../../shared/home-widget.ts";
import type { WidgetRoot } from "../../shared/widget.ts";
import { HomeWidgetStore } from "../home-widgets/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createHomeWidgetRoutes, createHomeWidgetToolRoutes } from "./home-widgets.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const KEY = `sk-ant-${"k".repeat(40)}`;
const meeting = {
  type: "Card",
  children: [
    { type: "Caption", value: `in 24 min (${KEY})` },
    { type: "Title", value: "Budget review" },
    { type: "Button", label: "Join", onClickAction: { type: "open_url", payload: { url: "https://meet.example.com/abc" } } },
  ],
};
const auth = {} as RequestAuth;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "omb-home-widget-routes-"));
  dirs.push(dir);
  const widgets = new HomeWidgetStore(dir);
  const caller = { botId: "scout", threadId: "chat-1", refusal: null as string | null, previewFails: false };
  const previews: WidgetRoot[] = [], changed: HomeWidget[] = [], deleted: string[] = [];
  const tools = createHomeWidgetToolRoutes({
    widgets, requireActive: () => {}, botId: () => caller.botId, threadId: () => caller.threadId, readBody: async () => body,
    refusal: () => caller.refusal,
    preview: (root) => { previews.push(root); return caller.previewFails ? { ok: false, error: "no room for it" } : { ok: true }; },
    changed: (widget) => changed.push(widget), deleted: (id) => deleted.push(id),
  });
  let body: unknown;
  const tool = (name: "pin" | "unpin", input: unknown) => { body = input; return callRoute(tools, { method: "POST", path: `/api/internal/home-widgets/${name}`, auth }); };
  const viewer = { bots: new Set(["scout"]), threads: new Set(["chat-1"]), level: "edit" as BotAccessLevel };
  const routes = createHomeWidgetRoutes({
    widgets, deleted: (id) => deleted.push(id),
    visibleFor: () => ({ bot: (id) => viewer.bots.has(id), thread: (id) => viewer.threads.has(id), level: () => viewer.level }),
  });
  const list = async () => (await callRoute(routes, { method: "GET", path: "/api/home-widgets", auth })).body.widgets as HomeWidget[];
  const remove = (id: string) => callRoute(routes, { method: "DELETE", path: `/api/home-widgets/${id}`, auth });
  return { widgets, caller, previews, changed, deleted, tool, viewer, list, remove };
}

describe("pin_widget and unpin_widget", () => {
  it("pins with a preview in the chat, re-pins in place without one, and unpins", async () => {
    const t = setup();
    const made = await t.tool("pin", { title: "Next meeting", size: "small", widget: meeting });
    expect(made.status).toBe(201);
    const [widget] = t.widgets.list();
    expect(widget).toMatchObject({ botId: "scout", threadId: "chat-1", title: "Next meeting", size: "small" });
    expect(made.body.text).toContain(`Pinned as widget ${widget!.id}`);
    expect(made.body.text).toContain('pick "Next meeting"');
    expect(made.body.text).toContain(`calls pin_widget with widget_id "${widget!.id}"`);
    expect(JSON.stringify(widget!.root)).not.toContain(KEY);
    expect(t.previews).toEqual([widget!.root]);
    expect(t.changed).toEqual([widget]);

    t.caller.threadId = "routine-run";
    const again = await t.tool("pin", { widget_id: widget!.id, title: "Next meeting", size: "medium", widget: { type: "Card", children: [{ type: "Text", value: "No more meetings today" }] } });
    expect(again).toEqual({ status: 200, body: { text: `Updated pinned widget ${widget!.id}.` } });
    expect(t.widgets.list()).toEqual([expect.objectContaining({ id: widget!.id, threadId: "chat-1", size: "medium" })]);
    expect(t.previews).toHaveLength(1);
    expect(t.changed).toHaveLength(2);

    t.caller.botId = "quill";
    expect((await t.tool("pin", { widget_id: widget!.id, title: "Mine now", size: "small", widget: meeting })).status).toBe(404);
    expect((await t.tool("unpin", { widget_id: widget!.id })).status).toBe(404);
    t.caller.botId = "scout";
    expect(await t.tool("unpin", { widget_id: widget!.id })).toEqual({ status: 200, body: { text: `Unpinned widget ${widget!.id}.` } });
    expect(t.widgets.list()).toEqual([]);
    expect(t.deleted).toEqual([widget!.id]);
  });

  it("refuses a tree a home screen can't draw, bad fields, a refused turn, and a preview that fails", async () => {
    const t = setup();
    expect(await t.tool("pin", { title: "Photo", size: "small", widget: { type: "Card", children: [{ type: "Image", src: "https://example.com/a.png" }] } }))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("cannot be drawn on a home screen") } });
    expect((await t.tool("pin", { title: "", size: "small", widget: meeting })).status).toBe(400);
    expect((await t.tool("pin", { title: "Meeting", size: "huge", widget: meeting })).status).toBe(400);
    t.caller.refusal = "Not from a guest's chat.";
    expect(await t.tool("pin", { title: "Meeting", size: "small", widget: meeting })).toEqual({ status: 403, body: { error: "Not from a guest's chat." } });
    t.caller.refusal = null;
    t.caller.previewFails = true;
    expect(await t.tool("pin", { title: "Meeting", size: "small", widget: meeting })).toEqual({ status: 400, body: { error: "no room for it" } });
    expect(t.widgets.list()).toEqual([]);
    expect(t.changed).toEqual([]);
  });
});

describe("GET and DELETE /api/home-widgets", () => {
  it("lists only widgets of chats the viewer reads, and removes one only for someone who may edit the bot", async () => {
    const t = setup();
    await t.tool("pin", { title: "Mine", size: "small", widget: meeting });
    t.caller.threadId = "someone-elses";
    await t.tool("pin", { title: "Theirs", size: "small", widget: meeting });
    expect((await t.list()).map((widget) => widget.title)).toEqual(["Mine"]);
    const hidden = t.widgets.list().find((widget) => widget.title === "Theirs")!;
    const mine = t.widgets.list().find((widget) => widget.title === "Mine")!;

    expect((await t.remove(hidden.id)).status).toBe(404);
    t.viewer.level = "chat";
    expect((await t.remove(mine.id)).status).toBe(403);
    t.viewer.level = "edit";
    expect(await t.remove(mine.id)).toEqual({ status: 200, body: { ok: true } });
    expect((await t.remove(mine.id)).status).toBe(404);
    expect(t.deleted).toEqual([mine.id]);
    expect(t.widgets.list().map((widget) => widget.id)).toEqual([hidden.id]);
  });
});
