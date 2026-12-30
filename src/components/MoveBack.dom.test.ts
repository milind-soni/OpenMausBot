// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ADVANCED_MODE_KEY } from "@/lib/interface-mode";
import { resetPlaceMovesForTest, usePlaceMoves, type PlaceMoveFacts, type PlaceMoveState, type PlaceMoveView } from "@/lib/place-move";
import { backLines, carriedLines } from "./MoveBack";
import { MovedToMyCloudRow } from "./MoveToMyCloud";
import { MovedToPlaceRows } from "./MoveToPlace";
import { RowMoveNote } from "./MoveTo";
/** Each move's quiet line, as a row draws it when it has no second line of its own. */
const Notes = () => createElement(Fragment, null, ...usePlaceMoves().moves.map((move) => createElement(RowMoveNote, { key: move.bot.id, move, shown: false })));


let container: HTMLDivElement, root: Root;
const MINI = { key: "s0a1b2c3d", name: "Mac mini" };
const CLOUD = { key: "cloud", name: "My Cloud" };
const onMini = (id: string, name: string) => ({ id, name, threadId: `t-${id}`, hidden: true, movedTo: { state: "moved", team: { id: `place-${MINI.key}`, name: MINI.name } } });
const onCloud = (id: string, name: string) => ({ id, name, threadId: `t-${id}`, hidden: true, movedTo: { state: "moved", team: { id: "my-cloud", name: "My Cloud" } } });
const state: { now: PlaceMoveState; facts: PlaceMoveFacts | null } = { now: { on: true, places: [], sources: [], moves: [] }, facts: null };
const page = {
  state: vi.fn(async () => state.now), facts: vi.fn(async () => state.facts), start: vi.fn(async () => ({ started: true })),
  cancel: vi.fn(async () => ({ cancelled: true, moves: [] })), retry: vi.fn(async () => ({ moves: [] })), seen: vi.fn(async () => ({ moves: [] })), open: vi.fn(async () => ({ opened: true })),
  onChanged: vi.fn(() => () => {}),
};
const cloudPage = { openMyCloud: vi.fn(async () => {}) };
const q = (selector: string) => document.body.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
const click = async (element: HTMLElement | null) => { expect(element).toBeTruthy(); await act(async () => element!.click()); await act(async () => {}); };
const button = (text: string) => [...document.body.querySelectorAll<HTMLElement>("button")].find((entry) => entry.textContent === text) ?? null;
async function show(node: Parameters<typeof root.render>[0]) {
  resetPlaceMovesForTest();
  await act(async () => root.render(node));
  await act(async () => {});
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => {});
}
const advanced = (on: boolean) => localStorage.setItem(ADVANCED_MODE_KEY, on ? "1" : "0");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.ogb = { placeMove: page, cloudSendPage: cloudPage } as never;
  advanced(false);
  state.now = { on: true, places: [{ ...MINI, state: "ready" }], sources: [{ ...MINI, state: "ready" }, { ...CLOUD, state: "ready" }], moves: [], here: { name: "Work laptop" } };
  state.facts = { bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "Work laptop" }, from: MINI, ai: null, folder: null, webhooks: 0 };
  for (const fn of [...Object.values(page), cloudPage.openMyCloud]) fn.mockClear();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; localStorage.clear(); });

it.each([false, true])("advanced %s: a bot on a server has Move to this computer in its row's menu, and the confirm says what main read there", async (on) => {
  advanced(on);
  state.facts = { ...state.facts!, ai: { name: "Claude", kind: "claudeAgent" }, webhooks: 2 };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  expect(q("[data-moved-to-place]")!.textContent).toBe("Rover lives on Mac mini");
  expect(q("[data-moved-row-menu]")).toBeNull();
  await click(q("[data-moved-row-actions]"));
  expect(all("[data-moved-row-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Move to"]);
  await click(q("[data-move-to-open]"));
  expect(all("[data-move-to]").map((item) => item.textContent)).toEqual(["This computerWhere you are", "My CloudWorks when this computer is off"]);
  await click(q("[data-move-to=computer]"));
  expect(page.facts).toHaveBeenCalledWith("rover", "computer");
  expect(q("[data-moved-row-menu]")).toBeNull();
  expect(document.body.textContent).toContain("Move Rover to this computer?");
  expect(q("[data-move-back-confirm]")!.textContent).toContain("Rover moves here with its chats, memory, files and routines, and works on this computer from then on.");
  const lines = all("[data-move-back-line]").map((line) => line.textContent);
  expect(lines.slice(0, 2)).toEqual(["Claude isn't signed in on this computer, so Rover will ask you to choose an AI here.", "Its webhooks stay off on this computer until you turn them on."]);
  expect(lines, on ? "Advanced lists every line that applies" : "Simple shows the two that matter most").toHaveLength(on ? 3 : 2);
  if (on) expect(lines[2]).toBe("Sign-ins and connected apps stay on Mac mini.");
  expect(page.start).not.toHaveBeenCalled();
  await click(button("Move"));
  expect(page.start).toHaveBeenCalledWith("rover", "computer");
  expect(q("[data-move-back-confirm]")).toBeNull();
});

it.each([false, true])("advanced %s: each bot on My Cloud has its own row, and right-click opens its Move to", async (on) => {
  advanced(on);
  await show(createElement(MovedToMyCloudRow, { bots: [onCloud("ada", "Ada"), onCloud("bo", "Bo")] as never }));
  expect(all("[data-moved-to-my-cloud]").map((row) => row.textContent)).toEqual(["Ada lives on My Cloud", "Bo lives on My Cloud"]);
  const row = all("[data-moved-to-my-cloud]")[1]!.parentElement!;
  await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })); });
  await click(q("[data-move-to-open]"));
  await click(q("[data-move-to=computer]"));
  expect(page.facts).toHaveBeenCalledWith("bo", "computer");
  expect(document.body.textContent).toContain("Move Bo to this computer?");
  await click(button("Cancel"));
  await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })); });
  expect(q("[data-moved-row-menu]")).toBeTruthy();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(q("[data-moved-row-menu]")).toBeNull();
  await click(q("[data-moved-to-my-cloud]"));
  expect(cloudPage.openMyCloud).toHaveBeenCalled();
});

it("with the switch off the moved rows are drawn as before: no menu, nothing to right-click", async () => {
  state.now = { on: false, places: [], moves: [] };
  for (const mode of [false, true]) {
    advanced(mode);
    await show(createElement("div", null, createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }), createElement(MovedToMyCloudRow, { bots: [onCloud("ada", "Ada")] as never })));
    expect(q("[data-moved-to-place]")!.textContent).toBe("Rover lives on Mac mini");
    expect(q("[data-moved-to-my-cloud]")!.textContent).toBe("Ada lives on My Cloud");
    expect(q("[data-moved-row-actions]")).toBeNull();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    q("[data-moved-to-place]")!.dispatchEvent(event);
    expect(event.defaultPrevented, "the right-click is the page's own, as before").toBe(false);
  }
  expect(page.facts).not.toHaveBeenCalled();
});

it("no Move to while the place can't send it back now; while it comes, the row says how far and its menu cancels", async () => {
  state.now = { ...state.now, sources: [{ ...MINI, state: "offline" }] };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  expect(q("[data-moved-row-actions]")).toBeNull();
  const coming: PlaceMoveView = { bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "Work laptop" }, from: MINI, state: "moving", step: "copy", cancel: true, progress: { done: 1, total: 4 } };
  state.now = { ...state.now, sources: [{ ...MINI, state: "ready" }], moves: [coming] };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  expect(q("[data-moved-row-text]")!.textContent).toBe("Moving Rover to this computer… 25%");
  await click(q("[data-moved-row-actions]"));
  expect(all("[data-moved-row-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Cancel move"]);
  await click(q("[data-move-action=cancel]"));
  expect(page.cancel).toHaveBeenCalledWith("rover");
  state.now = { ...state.now, moves: [{ ...coming, state: "failed", error: "Mac mini can't be reached.", detail: "fetch failed" }] };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  expect(q("[data-moved-row-text]")!.textContent).toBe("Rover lives on Mac mini");
  expect(q("[data-row-move-line]")!.textContent).toBe("Mac mini can't be reached.");
  expect(q("[data-row-move-retry]")).toBeTruthy();
  expect(q("[data-row-move-copy]")).toBeTruthy();
});

it("a bot back here: the line says where it lives now, what stays off, and opens nothing", async () => {
  const done: PlaceMoveView = { bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "Work laptop" }, from: MINI, state: "done", step: "done", cancel: false, offHere: { webhooks: ["Orders"], tools: [] } };
  state.now = { ...state.now, moves: [done] };
  await show(createElement(Notes));
  expect(q("[data-row-move-line]")!.textContent).toBe("Rover is back on this computer.");
  expect(q("[data-row-move-off-here]")!.textContent).toBe("Some of its webhooks and tools are off on this computer until you turn them on.");
  expect(button("Open Work laptop")).toBeNull();
  state.now = { ...state.now, moves: [{ ...done, state: "failed", step: "copy", cancel: true, offHere: undefined }] };
  await show(createElement(Notes));
  expect(q("[data-row-move-line]")!.textContent).toBe("Rover couldn't move to this computer yet. It's still working on Mac mini.");
});

it("a bot back here with its code: the line says where the code is, and which folder it left alone", async () => {
  const done: PlaceMoveView = { bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "Work laptop" }, from: MINI, state: "done", step: "done", cancel: false };
  const said: Array<[PlaceMoveView["project"], string | undefined]> = [
    [{ how: "forward", folder: "~/code/app" }, "Its changes are in ~/code/app."],
    [{ how: "own", folder: "~/bots/app" }, "Its code is in ~/bots/app."],
    [{ how: "own", folder: "~/bots/app", left: "~/code/app" }, "~/code/app couldn't simply be brought up to date, so nothing in it was changed. The code is in ~/bots/app."],
    [{ how: "own", folder: "~/bots/app", left: "~/code/app", partly: true }, "~/code/app couldn't be brought fully up to date, and some of its files may have changed. The code is in ~/bots/app."],
    [{ how: "stayed" }, "Its code couldn't be put on this computer. It is still on Mac mini."],
    [undefined, undefined],
  ];
  for (const [project, line] of said) {
    state.now = { ...state.now, moves: [{ ...done, ...(project ? { project } : {}) }] };
    await show(createElement(Notes));
    expect(q("[data-row-move-project]")?.textContent).toBe(line);
  }
});

it("the line of its code comes first, back here and carried on, in both modes", () => {
  const facts: PlaceMoveFacts = { bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "Work laptop" }, from: MINI, ai: { name: "Claude", kind: "claudeAgent" }, folder: null, webhooks: 1, code: { goes: true, lines: ["The code goes.", "And its history."] } };
  for (const on of [false, true]) {
    expect(backLines(facts, { bot: "Rover", from: "Mac mini" }, on)).toHaveLength(on ? 5 : 4);
    expect(backLines(facts, { bot: "Rover", from: "Mac mini" }, on).slice(0, 2)).toEqual(["The code goes.", "And its history."]);
    expect(carriedLines(facts, { bot: "Rover", place: "Studio", from: "Mac mini" }, false, on).slice(0, 2)).toEqual(["The code goes.", "And its history."]);
  }
});

it("Simple keeps the two lines that matter most; with nothing special, both modes say what stays where it is", () => {
  const facts: PlaceMoveFacts = { bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "Work laptop" }, from: MINI, ai: null, folder: null, webhooks: 0 };
  expect(backLines(facts, { bot: "Rover", from: "Mac mini" }, false)).toEqual(["Sign-ins and connected apps stay on Mac mini."]);
  expect(backLines(null, { bot: "Rover", from: "My Cloud" }, true)).toEqual(["Sign-ins and connected apps stay on My Cloud."]);
});

const STUDIO = { key: "s1122aabb", name: "Studio" }, OLD = { key: "s99887766", name: "Old box" };

it.each([false, true])("advanced %s: a bot on a server can be carried to My Cloud or another server of the person's own; the confirm says this computer carries it", async (on) => {
  advanced(on);
  state.now = { ...state.now, places: [{ ...MINI, state: "ready" }, { ...STUDIO, state: "ready" }, { ...OLD, state: "update" }],
    sources: [{ ...MINI, state: "ready" }, { ...STUDIO, state: "ready" }, { ...OLD, state: "update" }, { ...CLOUD, state: "ready" }] };
  state.facts = { bot: { id: "rover", name: "Rover" }, to: STUDIO, from: MINI, ai: { name: "Codex", kind: "codex" }, folder: null, webhooks: 1 };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  await click(q("[data-moved-row-actions]"));
  await click(q("[data-move-to-open]"));
  expect(all("[data-move-to]").map((item) => item.textContent)).toEqual(["This computerWhere you are", "My CloudWorks when this computer is off", "StudioYour own server", "Old boxUpdate Old box to move bots here"]);
  expect(all("[data-move-to]").map((item) => (item as HTMLButtonElement).disabled)).toEqual([false, false, false, true]);
  await click(q(`[data-move-to=${STUDIO.key}]`));
  expect(page.facts).toHaveBeenCalledWith("rover", STUDIO.key);
  expect(document.body.textContent).toContain("Move Rover to Studio?");
  expect(q("[data-move-carried-confirm]")!.textContent).toContain("Rover moves with its chats, memory, files and routines, and works on Studio from then on.");
  const lines = all("[data-move-back-line]").map((line) => line.textContent);
  expect(lines, on ? "Advanced lists every line that applies" : "Simple shows the one that matters most, and who carries it").toEqual(on
    ? ["Codex isn't signed in on Studio, so Rover will ask you to choose an AI there.", "Its webhooks stay off on Studio until you turn them on.", "Sign-ins and connected apps stay on Mac mini.",
      "This computer carries it, so keep it awake until the move is done."]
    : ["Codex isn't signed in on Studio, so Rover will ask you to choose an AI there.", "This computer carries it, so keep it awake until the move is done."]);
  await click(button("Move"));
  expect(page.start).toHaveBeenCalledWith("rover", STUDIO.key);
  expect(q("[data-move-carried-confirm]")).toBeNull();
});

it("while no move to My Cloud begins, a bot on a server isn't offered it, and one on My Cloud can leave as ever", async () => {
  state.now = { ...state.now, sources: [{ ...MINI, state: "ready" }, { ...CLOUD, state: "ready", onward: false }] };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  await click(q("[data-moved-row-actions]"));
  await click(q("[data-move-to-open]"));
  expect(all("[data-move-to]").map((item) => item.getAttribute("data-move-to"))).toEqual(["computer"]);
  await show(createElement(MovedToMyCloudRow, { bots: [onCloud("ada", "Ada")] as never }));
  await click(q("[data-moved-row-actions]"));
  await click(q("[data-move-to-open]"));
  expect(all("[data-move-to]").map((item) => item.getAttribute("data-move-to"))).toEqual(["computer", MINI.key]);
});

it.each([false, true])("advanced %s: a bot on My Cloud can go to a server of the person's own, never to My Cloud again; a refusal stays in the confirm", async (on) => {
  advanced(on);
  state.facts = { bot: { id: "ada", name: "Ada" }, to: MINI, from: CLOUD, ai: null, folder: null, webhooks: 0 };
  page.start.mockRejectedValueOnce(new Error("Error invoking remote method 'place-move:start': Error: Mac mini has other people on it, so bots don't move there."));
  await show(createElement(MovedToMyCloudRow, { bots: [onCloud("ada", "Ada")] as never }));
  await click(q("[data-moved-row-actions]"));
  await click(q("[data-move-to-open]"));
  expect(all("[data-move-to]").map((item) => item.getAttribute("data-move-to"))).toEqual(["computer", MINI.key]);
  await click(q(`[data-move-to=${MINI.key}]`));
  expect(document.body.textContent).toContain("Move Ada to Mac mini?");
  expect(all("[data-move-back-line]").map((line) => line.textContent)).toEqual(["Sign-ins and connected apps stay on My Cloud.", "This computer carries it, so keep it awake until the move is done."]);
  await click(button("Move"));
  expect(q("[role=alert]")!.textContent).toBe("Mac mini has other people on it, so bots don't move there.");
});

it("while a bot is carried on, its row says where to and how far, its menu cancels, and a failure says it still works where it was", async () => {
  state.now = { ...state.now, places: [{ ...MINI, state: "ready" }, { ...STUDIO, state: "ready" }], sources: [{ ...MINI, state: "ready" }, { ...STUDIO, state: "ready" }] };
  const carried: PlaceMoveView = { bot: { id: "rover", name: "Rover" }, to: STUDIO, from: MINI, state: "moving", step: "copy", cancel: true, progress: { done: 3, total: 4 } };
  state.now = { ...state.now, moves: [carried] };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  expect(q("[data-moved-row-text]")!.textContent).toBe("Moving Rover to Studio… 75%");
  await click(q("[data-moved-row-actions]"));
  expect(all("[data-moved-row-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Cancel move"]);
  await click(q("[data-move-action=cancel]"));
  expect(page.cancel).toHaveBeenCalledWith("rover");
  state.now = { ...state.now, moves: [{ ...carried, state: "failed", progress: undefined }] };
  await show(createElement(MovedToPlaceRows, { bots: [onMini("rover", "Rover")] as never }));
  expect(q("[data-row-move-line]")!.textContent).toBe("Rover couldn't move to Studio yet. It's still working on Mac mini.");
  state.now = { ...state.now, moves: [{ ...carried, state: "done", step: "done", cancel: false, progress: undefined }] };
  await show(createElement(Notes));
  expect(q("[data-row-move-line]"), "the row it leaves says where it lives: nothing waits to be closed").toBeNull();
});

it("the confirm of a bot carried on always says this computer carries it, in both modes", () => {
  const names = { bot: "Rover", place: "My Cloud", from: "Mac mini" };
  const facts: PlaceMoveFacts = { bot: { id: "rover", name: "Rover" }, to: CLOUD, from: MINI, ai: null, folder: null, webhooks: 3 };
  expect(carriedLines(facts, names, true, false)).toEqual(["Sign-ins and connected apps stay on Mac mini.", "This computer carries it, so keep it awake until the move is done."]);
  expect(carriedLines(null, names, true, true), "webhooks come on at My Cloud: nothing to say of them").toEqual(["Sign-ins and connected apps stay on Mac mini.", "This computer carries it, so keep it awake until the move is done."]);
});
