// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { TeamFileView } from "../../../shared/team-files";

const f = vi.hoisted(() => ({ api: vi.fn(), serverFetch: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: f.api }));
vi.mock("@/lib/relay-server", async (original) => ({ ...await original<typeof import("@/lib/relay-server")>(), serverFetch: f.serverFetch }));
const { BotEditorStore, initialState } = await import("@/state/store");
const { ApiError } = await import("@/state/api");
const { setLocale } = await import("@/lib/i18n");
const { FilesPage } = await import("./FilesPage");

const LAST = { action: "uploaded", person: "Bob Chen", at: Date.now() };
const file = (path: string, canDelete = true, extra: object = {}) => ({ path, name: path.split("/").at(-1)!, kind: "file", size: 5, modifiedAt: 1, last: LAST, canDelete, ...extra }) as unknown as TeamFileView;
const folder = (path: string, canDelete = true) => file(path, canDelete, { kind: "folder", last: { ...LAST, action: "folder" } });
let shelf: Record<string, TeamFileView[] | Error>, host: HTMLDivElement, root: Root;

const settle = async () => { for (let at = 0; at < 8; at += 1) await act(async () => { await Promise.resolve(); }); };
const draw = async () => {
  const value = { state: initialState, dispatch: f.dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => root.render(createElement(BotEditorStore, { value: value as never, children: createElement(FilesPage) })));
  await settle();
};
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-team-file]")].map((row) => row.dataset.teamFile);
const press = async (target: Element | null | undefined) => { await act(async () => { target!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); }); await settle(); };
const row = (path: string) => host.querySelector(`[data-team-file="${path}"]`)!;
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const menuOf = async (path: string) => { const more = row(path).querySelector<HTMLElement>('[aria-haspopup="menu"]')!; more.focus(); await press(more); return items().map((item) => item.textContent); };
const choose = async (path: string, label: string) => { await menuOf(path); await press(items().find((item) => item.textContent === label)); };
const sheet = () => document.querySelector<HTMLElement>('[aria-modal="true"]');
const submit = async () => { await act(async () => { sheet()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }); await settle(); };
const type = (text: string) => act(async () => {
  const field = sheet()!.querySelector("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((each) => each.textContent === label);
const posts = () => f.api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST").map(([path, init]) => [path.split("/").at(-1), JSON.parse(String((init as RequestInit).body))]);
const picked = async (...names: string[]) => {
  const input = host.querySelector<HTMLInputElement>("[data-testid=team-files-picker]")!;
  Object.defineProperty(input, "files", { configurable: true, value: names.map((name) => new File(["x"], name)) });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
};
const uploads = () => [...host.querySelectorAll<HTMLElement>("[data-team-upload]")].map((one) => one.innerText || one.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  shelf = { "": [folder("Brand", false), folder("Plans"), file("logo.png", false), file("notes.md")], Plans: [file("Plans/may.md")], Brand: [] };
  f.dispatch.mockReset();
  f.serverFetch.mockReset().mockResolvedValue(new Response("{}"));
  f.api.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") return {};
    const at = new URL(path, "http://x").searchParams.get("path") ?? "", entries = shelf[at];
    if (entries instanceof Error) throw entries;
    return { path: at, entries, uploadMax: 100, cap: 1000 };
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("lists what is there and offers each person only what they may do", async () => {
  await draw();
  expect(rows()).toEqual(["Brand", "Plans", "logo.png", "notes.md"]);
  expect(row("notes.md").textContent).toContain("Uploaded by Bob Chen");
  expect(row("Brand").querySelector('[aria-haspopup="menu"]'), "nothing to do to a folder of someone else's").toBeNull();
  expect(await menuOf("logo.png")).toEqual(["Download"]);
  await press(items()[0]);
  expect(await menuOf("notes.md")).toEqual(["Download", "Rename", "Move", "Delete"]);
});
it("walks into a folder and back by its path, and takes the keyboard along", async () => {
  await draw();
  const enter = async (target: HTMLElement) => { target.focus(); await press(target); };
  await enter(row("Plans").querySelector("button")!);
  expect(rows()).toEqual(["Plans/may.md"]);
  expect([document.activeElement?.textContent, document.activeElement?.getAttribute("aria-current")]).toEqual(["Plans", "page"]);
  await enter(button("Team files")!);
  expect(rows()).toHaveLength(4);
  expect(document.activeElement).toBe(row("Brand").querySelector("button"));
});
it("says who changed a folder a file arrived in, not who uploaded it", async () => {
  shelf[""] = [folder("Brand"), { ...folder("Plans"), last: { ...LAST, inside: true } } as TeamFileView];
  await draw();
  expect([row("Brand").textContent, row("Plans").textContent]).toEqual([expect.stringContaining("Made by Bob Chen"), expect.stringContaining("Changed by Bob Chen")]);
});
it("makes a folder in the folder on screen", async () => {
  await draw();
  await press(row("Plans").querySelector("button"));
  await press(button("Add"));
  await press(items().find((item) => item.textContent === "New folder"));
  await type(" June ");
  await submit();
  expect(posts()).toEqual([["folder", { path: "Plans/June" }]]);
  expect(sheet()).toBeNull();
});
it("renames, and keeps the question open with the reason when the name is taken", async () => {
  await draw();
  await choose("notes.md", "Rename");
  await type("plan.md");
  f.api.mockImplementationOnce(async () => { throw new ApiError("no", 409, { code: "exists" }); });
  await submit();
  expect(sheet()!.querySelector('[role="alert"]')?.textContent).toMatch(/\w+/);
  await submit();
  expect(posts().at(-1)).toEqual(["rename", { from: "notes.md", to: "plan.md" }]);
  expect(sheet()).toBeNull();
});
it("moves a folder anywhere but into itself", async () => {
  await draw();
  await choose("Plans", "Move");
  expect([...sheet()!.querySelectorAll<HTMLElement>("[data-move-to]")].map((one) => one.dataset.moveTo)).toEqual(["Brand"]);
  expect(button("Move", sheet()!)!.disabled, "it is here already").toBe(true);
  await press(sheet()!.querySelector("[data-move-to]"));
  expect(document.activeElement, "the keyboard goes along").toBe(sheet()!.querySelector('[aria-current="page"]'));
  expect(document.activeElement!.textContent).toBe("Brand");
  await submit();
  expect(posts()).toEqual([["rename", { from: "Plans", to: "Brand/Plans" }]]);
});
it("asks before it deletes, says that a folder takes everything with it, and keeps the keyboard in the list", async () => {
  await draw();
  await choose("Plans", "Delete");
  expect(sheet()!.textContent).toContain("Everything in it goes too");
  expect(posts()).toEqual([]);
  shelf[""] = (shelf[""] as TeamFileView[]).filter((one) => one.path !== "Plans");
  await press(button("Delete", sheet()!));
  expect(sheet()).toBeNull();
  expect(posts()).toEqual([["delete", { path: "Plans" }]]);
  expect(document.activeElement?.closest<HTMLElement>("[data-team-file]")?.dataset.teamFile).toBe("logo.png");
});
it("shows an upload in its own row until it has arrived, and lets a refused one go again", async () => {
  let arrive = () => {};
  f.serverFetch.mockImplementationOnce(() => new Promise((done) => { arrive = () => done(new Response("{}")); })).mockResolvedValueOnce(new Response(JSON.stringify({ code: "full" }), { status: 413 }));
  await draw();
  await picked("one.txt", "two.txt");
  expect(uploads()).toEqual([expect.stringContaining("Uploading"), expect.stringContaining("Waiting")]);
  arrive();
  await settle();
  expect(uploads()).toEqual([expect.stringContaining("two.txt")]);
  expect(host.querySelector('[data-team-upload="failed"] [role="alert"]')).not.toBeNull();
  await press(button("Try again"));
  expect(uploads()).toEqual([]);
  expect(f.serverFetch).toHaveBeenCalledTimes(3);
});
it("offers to try again once where an upload failed without a reason", async () => {
  f.serverFetch.mockRejectedValueOnce(new TypeError("offline"));
  await draw();
  await picked("one.txt");
  expect(uploads()).toEqual([expect.stringMatching(/one\.txtUpload failedTry again$/)]);
});
it("is one line and one button when nothing is there", async () => {
  shelf[""] = [];
  await draw();
  expect([...host.querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Add"]);
  expect(host.querySelector("[data-list-empty] p")?.textContent).toBe("Nothing here yet");
});
it("says in one line that it didn't load, and reads again", async () => {
  const kept = shelf[""];
  shelf[""] = new Error("down");
  await draw();
  expect(host.querySelector("[data-files-add]"), "no adding to what can't be seen").toBeNull();
  shelf[""] = kept!;
  await press([...host.querySelectorAll("button")].find((each) => each.textContent === "Try again"));
  expect(rows()).toHaveLength(4);
});
it("reads a text file here and offers the whole of it", async () => {
  f.serverFetch.mockResolvedValue(new Response("Hello team"));
  await draw();
  await press(row("notes.md").querySelector("button"));
  expect(sheet()!.textContent).toContain("Hello team");
  expect(sheet()!.querySelector("a[download]")?.getAttribute("href")).toContain("download=1");
});
