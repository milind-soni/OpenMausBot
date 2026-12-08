// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "codemirror";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileVersion } from "../../../shared/file-edit";

interface Disk { text: string; versions: FileVersion[]; saves: Array<{ text: string; base: string; force: boolean }>; opens: number; refuse?: string; hold?: Promise<void> }
const disk: Disk = { text: "", versions: [], saves: [], opens: 0 };
const sha = (text: string) => `sha:${text}`;
let ids = 0;

vi.mock("@/lib/relay-server", () => ({
  serverFetch: async (url: string, init: { body: string }) => {
    const held = disk.hold;
    disk.hold = undefined;
    if (held) await held;
    const body = JSON.parse(init.body) as { path: string; text?: string; base?: string; force?: boolean; id?: string };
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/edit/open")) disk.opens += 1;
    if (url.endsWith("/edit/open")) return reply(200, { path: body.path, text: disk.text, sha: sha(disk.text), versions: [...disk.versions].reverse() });
    if (url.endsWith("/edit/version")) {
      const version = disk.versions.find((each) => each.id === body.id);
      return version ? reply(200, { text: version.sha.slice(4), version }) : reply(404, { error: "gone", code: "no_version" });
    }
    disk.saves.push({ text: body.text!, base: body.base!, force: body.force === true });
    if (disk.refuse) return reply(409, { error: "changed", code: disk.refuse });
    if (!body.force && body.base !== sha(disk.text)) return reply(409, { error: "changed", code: "file_changed" });
    if (disk.versions.at(-1)?.sha !== sha(disk.text)) disk.versions.push({ id: `v${++ids}`, at: 1_700_000_000_000, by: "before", bytes: disk.text.length, sha: sha(disk.text) });
    disk.text = body.text!;
    disk.versions.push({ id: `v${++ids}`, at: 1_700_000_060_000, by: "you", bytes: disk.text.length, sha: sha(disk.text) });
    return reply(200, { sha: sha(disk.text), versions: [...disk.versions].reverse() });
  },
}));

const { EditableFile } = await import("./EditableFile");
const { prefetchFileEdit } = await import("@/lib/file-edit");

let host: HTMLDivElement, root: Root;
const message = { threadId: "t1", messageId: "m1" };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([] as unknown as DOMRectList);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect());
  Object.assign(disk, { text: "# Plan\n\nLeave at 9.\n", versions: [], saves: [], opens: 0, refuse: undefined, hold: undefined });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(loaded = disk.text, enabled = true) {
  await act(async () => root.render(createElement(EditableFile, {
    key: String(Math.random()), enabled, fill: true, message, path: "/w/plan.md", name: "plan.md", loaded,
    tools: () => createElement("span", { "data-tools": "" }),
    children: (view: { text: string; current: boolean }) => createElement("pre", { "data-view": view.current ? "current" : "earlier" }, view.text),
  })));
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
}

const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector);
const click = (selector: string) => act(async () => { button(selector)!.click(); await new Promise((done) => setTimeout(done, 0)); });
const shown = () => host.querySelector("[data-view]")?.textContent;
async function editor(): Promise<EditorView> {
  await vi.waitFor(() => expect(host.querySelector(".cm-content")).not.toBeNull());
  return EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-content")!)!;
}
async function type(text: string) {
  const view = await editor();
  await act(async () => { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }); });
}
const pickVersion = (id: string) => act(async () => {
  const select = host.querySelector<HTMLSelectElement>("[data-file-versions] select, select[data-file-versions]")!;
  select.value = id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise((done) => setTimeout(done, 0));
});

describe("a file edited by hand beside the chat", () => {
  it("saves the person's text over the bot's file from where they started, then shows it with the earlier version to go back to", async () => {
    await show();
    expect(shown()).toBe("# Plan\n\nLeave at 9.\n");
    await click("[data-file-edit-start]");
    expect((await editor()).state.doc.toString()).toBe("# Plan\n\nLeave at 9.\n");
    await type("# Plan\n\nLeave at 8.\n");
    expect(host.textContent).toContain("Not saved yet");
    await click("[data-file-edit-save]");
    expect(disk.saves).toEqual([{ text: "# Plan\n\nLeave at 8.\n", base: sha("# Plan\n\nLeave at 9.\n"), force: false }]);
    expect(shown()).toBe("# Plan\n\nLeave at 8.\n");
    expect(host.querySelector("[data-view]")!.getAttribute("data-view")).toBe("current");
    expect(host.textContent).toContain("Saved");

    const options = [...host.querySelector<HTMLSelectElement>("select")!.options].map((option) => option.text);
    expect(options[0]).toBe("Current version");
    expect(options[1]).toMatch(/^Before your edit, /);
    await pickVersion("v1");
    expect(shown()).toBe("# Plan\n\nLeave at 9.\n");
    expect(host.querySelector("[data-view]")!.getAttribute("data-view")).toBe("earlier");
    expect(button("[data-file-edit-start]")).toBeNull();
    await click("[data-file-version-restore]");
    expect(disk.text).toBe("# Plan\n\nLeave at 9.\n");
    expect(shown()).toBe("# Plan\n\nLeave at 9.\n");
    expect(host.querySelector("[data-view]")!.getAttribute("data-view")).toBe("current");
  });

  it("shows the person's saved edit, not the message's older copy, when the pane opens again", async () => {
    disk.versions.push({ id: "v0", at: 1, by: "before", bytes: 3, sha: sha("old") }, { id: "v9", at: 2, by: "you", bytes: 3, sha: sha(disk.text) });
    await show("the copy the message carries\n");
    expect(shown()).toBe("# Plan\n\nLeave at 9.\n");
  });

  it("draws a saved edit on its first frame when the pane asked while the file loaded, without asking twice", async () => {
    disk.versions.push({ id: "v9", at: 2, by: "you", bytes: 3, sha: sha(disk.text) });
    prefetchFileEdit({ ...message, path: "/w/plan.md" });
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    act(() => root.render(createElement(EditableFile, {
      enabled: true, fill: true, message, path: "/w/plan.md", name: "plan.md", loaded: "the copy the message carries\n",
      tools: () => null,
      children: (view: { text: string; current: boolean }) => createElement("pre", { "data-view": "current" }, view.text),
    })));
    expect(shown()).toBe("# Plan\n\nLeave at 9.\n");
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(disk.opens).toBe(1);
  });

  it("keeps an unsaved draft when the pane closes and comes back", async () => {
    await show();
    await click("[data-file-edit-start]");
    await type("half-written\n");
    await act(async () => { await new Promise((done) => setTimeout(done, 450)); });
    await act(async () => root.unmount());
    root = createRoot(host);
    await show();
    expect((await editor()).state.doc.toString()).toBe("half-written\n");
    await click("[data-file-edit-save]");
    expect(disk.text).toBe("half-written\n");
    await act(async () => root.unmount());
    root = createRoot(host);
    await show();
    expect(host.querySelector(".cm-content")).toBeNull();
  });

  it("says when the file changed meanwhile, and saves over it only when asked", async () => {
    await show();
    await click("[data-file-edit-start]");
    disk.text = "the bot wrote this\n";
    await type("mine\n");
    await click("[data-file-edit-save]");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("The file changed after you started editing.");
    expect(disk.text).toBe("the bot wrote this\n");
    await act(async () => { [...host.querySelectorAll("button")].find((each) => each.textContent === "Save yours over it")!.click(); await new Promise((done) => setTimeout(done, 0)); });
    expect(disk.saves.at(-1)).toMatchObject({ text: "mine\n", force: true });
    expect(disk.text).toBe("mine\n");
    expect(shown()).toBe("mine\n");
  });

  it("saves an edited Windows file with Windows line ends", async () => {
    disk.text = "one\r\ntwo\r\n";
    await show();
    await click("[data-file-edit-start]");
    const view = await editor();
    await act(async () => { view.dispatch({ changes: { from: view.state.doc.length, insert: "three\r\n" } }); });
    await click("[data-file-edit-save]");
    expect(disk.saves.at(-1)!.text).toBe("one\r\ntwo\r\nthree\r\n");
  });

  it("keeps what the person typed while a save was on its way", async () => {
    await show();
    await click("[data-file-edit-start]");
    await type("first\n");
    let answer!: () => void;
    disk.hold = new Promise<void>((done) => { answer = done; });
    await act(async () => { button("[data-file-edit-save]")!.click(); });
    await type("first, then more\n");
    await act(async () => { answer(); await new Promise((done) => setTimeout(done, 0)); });
    expect(disk.text).toBe("first\n");
    expect((await editor()).state.doc.toString()).toBe("first, then more\n");
    expect(host.querySelector("[role=status]")!.textContent).toBe("Not saved yet");
    await click("[data-file-edit-save]");
    expect(disk.saves.at(-1)).toMatchObject({ text: "first, then more\n", base: sha("first\n") });
  });

  it("keeps a draft typed just before the pane closed", async () => {
    await show();
    await click("[data-file-edit-start]");
    await type("typed a moment ago\n");
    await act(async () => root.unmount());
    root = createRoot(host);
    await show();
    expect((await editor()).state.doc.toString()).toBe("typed a moment ago\n");
    await act(async () => { [...host.querySelectorAll("button")].find((each) => each.textContent === "Cancel")!.click(); });
  });

  it("stays on the current version when an earlier one finishes loading after the person went back", async () => {
    await show();
    await click("[data-file-edit-start]");
    await type("# Plan\n\nLeave at 8.\n");
    await click("[data-file-edit-save]");
    let answer!: () => void;
    disk.hold = new Promise<void>((done) => { answer = done; });
    await pickVersion(host.querySelectorAll("option")[1]!.value);
    await pickVersion("");
    await act(async () => { answer(); await new Promise((done) => setTimeout(done, 50)); });
    expect(host.querySelector("[data-view]")!.getAttribute("data-view")).toBe("current");
    expect(shown()).toBe("# Plan\n\nLeave at 8.\n");
  });

  it("shows no Edit button when the file can't be edited here, and draws the file as before", async () => {
    await show(disk.text, false);
    expect(button("[data-file-edit-start]")).toBeNull();
    expect(host.querySelector("[data-tools]")).not.toBeNull();
    expect(shown()).toBe("# Plan\n\nLeave at 9.\n");
  });
});
