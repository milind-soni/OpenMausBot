import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createMacWidgets, macWidgetList } from "./mac-widgets.mjs";

const WORDS = { empty: "Nothing yet", newest: "Newest" };
const pinned = (root, more = {}) => ({ id: "hwAbc12345", botId: "bot 1", threadId: "t/1", title: "To-dos", size: "medium", root, ...more });
const rootOf = (root) => macWidgetList([pinned(root)], WORDS).widgets[0].root;

test("a pinned widget opens the chat it was made in", () => {
  const list = macWidgetList([pinned({ type: "Card", children: [] })], WORDS);
  assert.equal(list.version, 1);
  assert.deepEqual(list.words, WORDS);
  assert.deepEqual(list.widgets.map(({ id, title, link }) => ({ id, title, link })), [{ id: "hwAbc12345", title: "To-dos", link: "openmausbot://thread/t%2F1?bot=bot%201" }]);
});

test("a to-do list becomes rows of an icon and a line of text", () => {
  const root = rootOf({ type: "ListView", children: [
    { type: "ListViewItem", onClickAction: { type: "open_thread", payload: { botId: "b2", threadId: "t2" } }, children: [
      { type: "Icon", name: "check-circle", color: "success", size: "lg" },
      { type: "Text", value: "Send the invoice", truncate: true },
    ] },
  ] });
  assert.deepEqual(root, { kind: "stack", axis: "vertical", gap: 8, padding: 0, align: "leading", fill: "none", grow: false, link: "", children: [
    { kind: "stack", axis: "horizontal", gap: 10, padding: 0, align: "center", fill: "none", grow: false, link: "openmausbot://thread/t2?bot=b2", children: [
      { kind: "icon", symbol: "checkmark.circle", size: 20, ink: "success" },
      { kind: "text", value: "Send the invoice", size: 14, weight: "regular", ink: "primary", lines: 1 },
    ] },
  ] });
});

test("a press opens an https page, a bot's chat or a group's chat, and nothing else", () => {
  const link = (onClickAction) => rootOf({ type: "Card", children: [{ type: "Button", label: "Go", onClickAction }] }).children[0].link;
  assert.equal(link({ type: "open_url", payload: { url: "https://example.com/a?b=1" } }), "https://example.com/a?b=1");
  assert.equal(link({ type: "open_url", payload: { url: "http://example.com" } }), "");
  assert.equal(link({ type: "open_url", payload: { url: "file:///etc/passwd" } }), "");
  assert.equal(link({ type: "open_thread", payload: { groupId: "g1", threadId: "t9" } }), "openmausbot://thread/t9");
  assert.equal(link({ type: "open_thread", payload: { botId: "b1", threadId: "../x" } }), "");
  assert.equal(link({ type: "send_message", payload: {} }), "");
  assert.equal(link(undefined), "");
});

test("numbers from a tree stay inside what the widget can lay out", () => {
  const root = rootOf({ type: "Card", gap: 900, padding: [4, 99, 0, 2], background: "surface", flex: 1, children: [
    { type: "Progress", value: 7, label: "Done" },
    { type: "Title", value: "Big", size: "5xl", weight: "bold", maxLines: 40 },
    { type: "Badge", label: "New", color: "discovery", variant: "solid" },
    { type: "Icon", name: "no-such-icon" },
  ] });
  assert.deepEqual({ gap: root.gap, padding: root.padding, fill: root.fill, grow: root.grow }, { gap: 24, padding: 16, fill: "surface", grow: true });
  assert.deepEqual(root.children, [
    { kind: "progress", value: 1, label: "Done" },
    { kind: "text", value: "Big", size: 48, weight: "bold", ink: "primary", lines: 6 },
    { kind: "badge", label: "New", tone: "info", solid: true },
    { kind: "icon", symbol: "circle.fill", size: 16, ink: "secondary" },
  ]);
});

test("a type this build does not know draws its children, and a tree stops at sixty nodes", () => {
  const unknown = rootOf({ type: "Card", children: [{ type: "Carousel", children: [{ type: "Text", value: "inside" }] }, { type: "Chart" }] });
  assert.deepEqual(unknown.children.map((child) => child.kind), ["stack"]);
  assert.equal(unknown.children[0].children[0].value, "inside");
  const wide = rootOf({ type: "Card", children: Array.from({ length: 200 }, () => ({ type: "Divider" })) });
  assert.equal(wide.children.length, 59);
});

test("a widget without a chat or a tree is left out", () => {
  const list = macWidgetList([pinned({ type: "Card" }, { threadId: 7 }), pinned(null), null, pinned({ type: "Card" }, { id: "hwKept00001" })], WORDS);
  assert.deepEqual(list.widgets.map((widget) => widget.id), ["hwKept00001"]);
});

test("the helper gets the list at once and again when the server pins, but not for an unchanged file", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mac-widgets-"));
  const helper = path.join(dir, "widget-sync"), got = path.join(dir, "got.log");
  writeFileSync(helper, `#!/bin/sh\ncat >> "${got}"\nprintf '\\n' >> "${got}"\n`);
  chmodSync(helper, 0o755);
  const store = (widgets) => {
    // By rename, as the server writes it.
    writeFileSync(path.join(dir, "next.json"), JSON.stringify({ version: 1, widgets }));
    renameSync(path.join(dir, "next.json"), path.join(dir, "home-widgets.json"));
  };
  const lists = () => { try { return readFileSync(got, "utf8").trim().split("\n").map((line) => JSON.parse(line)); } catch { return []; } };
  const until = async (count) => { for (let tries = 0; tries < 100 && lists().length < count; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50)); };
  const widgets = createMacWidgets({ helper, t: (key) => key });
  try {
    widgets.watch(dir);
    await until(1);
    assert.deepEqual(lists(), [{ version: 1, words: { empty: "native.widgets.empty", newest: "native.widgets.newest" }, widgets: [] }]);
    store([pinned({ type: "Card", children: [] })]);
    await until(2);
    assert.deepEqual(lists().map((list) => list.widgets.length), [0, 1]);
    store([pinned({ type: "Card", children: [] })]);
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(lists().length, 2);
  } finally {
    widgets.close();
  }
});

test("without the helper, watching does nothing", () => {
  createMacWidgets({ helper: false, t: (key) => key }).watch("/no/such/dir");
  createMacWidgets({ helper: "/no/such/widget-sync", t: (key) => key }).watch("/no/such/dir");
});
