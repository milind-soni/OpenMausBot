// @vitest-environment happy-dom
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ADVANCED_MODE_KEY } from "@/lib/interface-mode";
import { resetPlaceMovesForTest, usePlaceMoves, type PlaceMoveFacts, type PlaceMoveState, type PlaceMoveView } from "@/lib/place-move";
import { MovedBotRows } from "./MoveToTeam";
import { MovedToPlaceRows, confirmLines, useMoveToPlace } from "./MoveToPlace";
import { RowMoveNote } from "./MoveTo";
/** Each move's quiet line, as a row draws it when it has no second line of its own. */
const Notes = () => createElement(Fragment, null, ...usePlaceMoves().moves.map((move) => createElement(RowMoveNote, { key: move.bot.id, move, shown: false })));


let container: HTMLDivElement, root: Root;
const MINI = { key: "s0a1b2c3d", name: "Mac mini" };
const ROVER = { id: "rover", name: "Rover", threadId: "t1" };
const state: { now: PlaceMoveState; facts: PlaceMoveFacts | null } = { now: { on: true, places: [{ ...MINI, state: "ready" }], moves: [] }, facts: null };
const page = {
  state: vi.fn(async () => state.now), facts: vi.fn(async () => state.facts), start: vi.fn(async () => ({ started: true })),
  cancel: vi.fn(async () => ({ cancelled: true, moves: [] })), retry: vi.fn(async () => ({ moves: [] })), seen: vi.fn(async () => ({ moves: [] })), open: vi.fn(async () => ({ opened: true })),
  onChanged: vi.fn(() => () => {}),
};
const q = (selector: string) => document.body.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
const click = async (element: HTMLElement | null) => { expect(element).toBeTruthy(); await act(async () => element!.click()); await act(async () => {}); };
const view = (more: Partial<PlaceMoveView>): PlaceMoveView => ({ bot: { id: "rover", name: "Rover" }, to: MINI, state: "moving", step: "copy", cancel: true, ...more });

/** A bot's menu as the sidebar builds it from the hook: one button per item, and the confirm. */
function Menu({ bot }: { bot: Record<string, unknown> }) {
  const move = useMoveToPlace();
  const item = (_icon: ReactNode, label: string, onClick?: () => void) => createElement("button", { key: label, type: "button", "data-item": label, onClick }, label);
  return createElement("div", null, ...move.items(bot as never, item), move.dialog);
}
const menu = async (bot: Record<string, unknown> = ROVER) => { await act(async () => root.render(createElement(Menu, { bot }))); await act(async () => {}); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.ogb = { placeMove: page } as never;
  localStorage.setItem(ADVANCED_MODE_KEY, "0");
  state.now = { on: true, places: [{ ...MINI, state: "ready" }], moves: [] };
  state.facts = { bot: { id: "rover", name: "Rover" }, to: MINI, ai: null, folder: null };
  for (const fn of Object.values(page)) fn.mockClear();
  resetPlaceMovesForTest();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; localStorage.clear(); });

it("the bot's menu offers Move to each server that takes one bot, and the confirm says what main read before it opened", async () => {
  state.facts = { bot: { id: "rover", name: "Rover" }, to: MINI, ai: { name: "Claude", kind: "claudeAgent" }, folder: "~/code/app" };
  await menu();
  expect(all("[data-item]").map((item) => item.textContent)).toEqual(["Move to Mac mini"]);
  expect(q("[data-place-move-confirm]")).toBeNull();
  await click(q("[data-item]"));
  expect(page.facts).toHaveBeenCalledWith("rover", "s0a1b2c3d");
  const confirm = q("[data-place-move-confirm]")!;
  expect(document.body.textContent).toContain("Move Rover to Mac mini?");
  expect(confirm.textContent).toContain("Rover moves with its chats, memory, files and routines, and works on Mac mini from then on.");
  // Simple: the two that matter most.
  expect(all("[data-place-move-stays]").map((line) => line.textContent)).toEqual(["Claude isn't signed in on Mac mini, so Rover will ask you to choose an AI there.", "Its working folder ~/code/app stays on this computer."]);
  expect(page.start).not.toHaveBeenCalled();
  await click([...document.body.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent === "Move") ?? null);
  expect(page.start).toHaveBeenCalledWith("rover", "s0a1b2c3d");
  expect(q("[data-place-move-confirm]")).toBeNull();
});

it("Advanced lists every line that applies; with nothing special, both modes say sign-ins and connected apps stay", async () => {
  const names = { bot: "Rover", place: "Mac mini" };
  const full: PlaceMoveFacts = { bot: { id: "rover", name: "Rover" }, to: MINI, ai: { name: "Claude", kind: "claudeAgent" }, folder: "~/code/app" };
  expect(confirmLines(full, names, true)).toHaveLength(3);
  expect(confirmLines(full, names, true)[2]).toBe("Sign-ins and connected apps stay on this computer.");
  expect(confirmLines(full, names, false)).toHaveLength(2);
  expect(confirmLines({ ...full, ai: null, folder: null }, names, false)).toEqual(["Sign-ins and connected apps stay on this computer."]);
  expect(confirmLines(null, names, true)).toEqual(["Sign-ins and connected apps stay on this computer."]);
});

it("the line of its code takes the folder's place, whether the code goes or stays", () => {
  const names = { bot: "Rover", place: "Mac mini" };
  const facts: PlaceMoveFacts = { bot: { id: "rover", name: "Rover" }, to: MINI, ai: { name: "Claude", kind: "claudeAgent" }, folder: "~/code/app" };
  for (const goes of [true, false]) expect(confirmLines({ ...facts, code: { goes, lines: ["What main says of the code.", "And of its history."] } }, names, false).slice(1)).toEqual(["What main says of the code.", "And of its history."]);
  expect(confirmLines({ ...facts, code: null }, names, false)[1]).toBe("Its working folder ~/code/app stays on this computer.");
});

it("no item for a server that can't take a bot now, for the Chief of Staff, the default bot, a bot that moved or one on its way", async () => {
  state.now = { on: true, places: [{ ...MINI, state: "update" }, { key: "s11111111", name: "Shared box", state: "shared" }, { key: "s22222222", name: "Attic", state: "offline" }], moves: [] };
  await menu();
  expect(all("[data-item]")).toEqual([]);
  state.now = { on: true, places: [{ ...MINI, state: "ready" }], moves: [] };
  resetPlaceMovesForTest();
  for (const bot of [{ ...ROVER, chiefOfStaff: true }, { ...ROVER, defaultBot: true }, { ...ROVER, movedTo: { state: "moved", team: { id: "my-cloud", name: "My Cloud" } } }]) {
    await menu(bot);
    expect(all("[data-item]"), JSON.stringify(bot)).toEqual([]);
  }
  state.now = { on: true, places: [{ ...MINI, state: "ready" }], moves: [view({})] };
  resetPlaceMovesForTest();
  await act(async () => window.dispatchEvent(new Event("focus")));
  await menu();
  expect(all("[data-item]")).toEqual([]);
});

it("with the switch off, or in a browser, nothing shows", async () => {
  state.now = { on: false, places: [], moves: [] };
  await menu();
  expect(all("[data-item]")).toEqual([]);
  delete (window as { ogb?: unknown }).ogb;
  resetPlaceMovesForTest();
  await act(async () => root.render(createElement(Notes)));
  expect(q("[data-row-move-note]")).toBeNull();
});

it("a refusal from main is said in the confirm, which stays open", async () => {
  page.start.mockRejectedValueOnce(new Error("Error invoking remote method 'place-move:start': Error: Garage has other people on it, so bots don't move there."));
  await menu();
  await click(q("[data-item]"));
  await click([...document.body.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent === "Move") ?? null);
  expect(q("[data-place-move-confirm] [role=alert]")!.textContent).toBe("Garage has other people on it, so bots don't move there.");
});

it("the line says how the move goes, with Cancel until its switch and none after, and nothing once it lives there", async () => {
  const lines = async (moves: PlaceMoveView[]) => {
    state.now = { on: true, places: [], moves };
    resetPlaceMovesForTest();
    await act(async () => root.render(createElement(Notes)));
    await act(async () => {});
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => {});
  };
  await lines([view({ progress: { done: 2, total: 5 } })]);
  expect(q("[data-row-move-line]")!.textContent).toBe("Moving Rover to Mac mini… 40%");
  expect(q("[data-row-move-cancel]")!.textContent).toBe("Cancel move");
  await click(q("[data-row-move-cancel]"));
  expect(page.cancel).toHaveBeenCalledWith("rover");
  await lines([view({ step: "freeze" })]);
  expect(q("[data-row-move-line]")!.textContent).toBe("Waiting for Rover to finish…");
  expect(q("[data-row-move-cancel]")).toBeTruthy();
  await lines([view({ state: "finishing", step: "switch", cancel: false })]);
  expect(q("[data-row-move-line]")!.textContent).toBe("Finishing Rover's move to Mac mini…");
  expect(q("[data-row-move-cancel]")).toBeNull();
  await lines([view({ state: "done", step: "done", cancel: false })]);
  expect(q("[data-row-move-note]"), "the row the bot leaves says where it lives").toBeNull();
});

it("a move that failed says what happened and what to do, with Try again, Cancel move and the detail to copy", async () => {
  state.now = { on: true, places: [], moves: [view({ state: "failed", error: "Rover couldn't move to Mac mini yet. It's still here and working. It tries again by itself.", code: "failed", detail: "fetch failed" }),
    view({ bot: { id: "big", name: "Big" }, state: "refused", code: "tooBig", error: "Big has 12 GB to carry (files, chat attachments and memory). A move carries up to 5 GB. Remove some files from its folder, then try again." })] };
  await act(async () => root.render(createElement(Notes)));
  await act(async () => {});
  const [failed, refused] = all("[data-row-move-note]");
  expect(failed!.dataset.rowMoveNote).toBe("failed");
  expect(failed!.querySelector("[data-row-move-line]")!.textContent).toContain("It's still here and working.");
  expect(failed!.querySelector("[data-row-move-retry]")!.textContent).toBe("Try again");
  expect(failed!.querySelector("[data-row-move-copy]")!.textContent).toBe("Copy details");
  expect(failed!.querySelector("[data-row-move-cancel]")!.textContent).toBe("Cancel move");
  await click(failed!.querySelector<HTMLElement>("[data-row-move-retry]"));
  expect(page.retry).toHaveBeenCalled();
  expect(refused!.querySelector("[data-row-move-line]")!.textContent).toContain("A move carries up to 5 GB.");
  expect(refused!.querySelector("[data-row-move-retry]")).toBeNull();
  expect(refused!.querySelector("[data-row-move-cancel]")!.textContent).toBe("Close");
});

it("a bot that moved to a server leaves a row that says where it lives and opens that place; other bots leave none", async () => {
  const bots = [{ id: "a", name: "Rover", movedTo: { state: "moved", team: { id: "place-s0a1b2c3d", name: "Mac mini" } } }, { id: "b", name: "Pip", movedTo: { state: "moving", team: { id: "place-s0a1b2c3d", name: "Mac mini" } } },
    { id: "c", name: "Ada", movedTo: { state: "moved", team: { id: "my-cloud", name: "My Cloud" } } }, { id: "d", name: "Zed" }];
  await act(async () => root.render(createElement(MovedToPlaceRows, { bots: bots as never })));
  expect(all("[data-moved-to-place]").map((row) => row.textContent)).toEqual(["Rover lives on Mac mini"]);
  await click(q("[data-moved-to-place]"));
  expect(page.open).toHaveBeenCalledWith("s0a1b2c3d");
  await act(async () => root.render(createElement(MovedBotRows, { bots: [...bots, { id: "e", name: "Tess", movedTo: { state: "moved", team: { id: "team-acme", name: "Acme" } } }] as never })));
  expect(all("[data-moved-bot]").map((row) => row.dataset.movedBot), "said once: the team rows leave it to this one").toEqual(["e"]);
});
