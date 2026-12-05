// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { resetViewHistory, useRecordViewHistory } from "@/hooks/use-view-history";
import { setLocale } from "@/lib/i18n";
import type { Action, AppState } from "@/state/store";
import { ViewHistoryButtons } from "./ViewHistoryButtons";

type Bot = { id: string; threadId: string; switchingTo?: string };
let state: AppState;
/** switchTask leaves the bot opening the conversation (`switchingTo`) until the test says how it ends. */
let slowSwitch = false;
let host: HTMLDivElement;
let root: Root;
const sent: Action[] = [];

/** The few store actions Back and Forward send, done the way the store does them. */
function dispatch(action: Action): void {
  sent.push(action);
  const bots = state.bots as unknown as Bot[];
  if (action.type === "select") state = { ...state, activeView: "chat", selectedId: action.id, newChat: null };
  else if (action.type === "switchTask") {
    const opened = (bot: Bot): Bot => slowSwitch ? { ...bot, switchingTo: action.threadId } : { ...bot, threadId: action.threadId };
    state = { ...state, activeView: "chat", selectedId: action.botId, newChat: null, bots: bots.map((bot) => bot.id === action.botId ? opened(bot) : bot) } as unknown as AppState;
  } else if (action.type === "newTask") state = { ...state, activeView: "chat", selectedId: action.botId, newChat: { session: 1, botId: action.botId, projectId: action.projectId, held: [] } };
  else if (action.type === "showRoutines") state = { ...state, activeView: "routines", newChat: null };
  // switchGroupTask: the room's other conversation arrives later (roomShows).
  render();
}

/** The bot opening a conversation could not open it: it keeps the one it had. */
function failSwitch(): void {
  state = { ...state, bots: (state.bots as unknown as Bot[]).map((bot) => ({ ...bot, switchingTo: undefined })) } as unknown as AppState;
  render();
}

/** The server answered: the bot shows the conversation it was opening. */
function finishSwitch(): void {
  state = { ...state, bots: (state.bots as unknown as Bot[]).map((bot) => ({ ...bot, threadId: bot.switchingTo ?? bot.threadId, switchingTo: undefined })) } as unknown as AppState;
  render();
}

/** The room's conversation on screen changes (the person picked one, or the server answered a switch). */
function roomShows(threadId: string): void {
  state = { ...state, groups: state.groups.map((room) => ({ ...room, threadId })) } as AppState;
  render();
}

function Harness() {
  useRecordViewHistory(state, dispatch);
  return createElement(ViewHistoryButtons);
}

function render() {
  flushSync(() => root.render(createElement(Harness)));
}

const button = (name: "back" | "forward") => host.querySelector<HTMLButtonElement>(`[data-view-${name}]`)!;
const click = (name: "back" | "forward") => flushSync(() => button(name).click());

beforeEach(() => {
  setLocale("en");
  resetViewHistory();
  sent.length = 0;
  slowSwitch = false;
  state = { activeView: "chat", selectedId: "a", bots: [{ id: "a", threadId: "t1" }, { id: "b", threadId: "u1" }], groups: [{ id: "room", threadId: "r1" }] } as unknown as AppState;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it("goes back and forward through the threads and pages opened, and is off at the ends", () => {
  render();
  expect(button("back").disabled).toBe(true);
  expect(button("forward").disabled).toBe(true);
  expect(button("back").getAttribute("aria-label")).toBe("Back");

  dispatch({ type: "switchTask", botId: "a", threadId: "t2" });
  dispatch({ type: "select", id: "b" });
  dispatch({ type: "showRoutines" });
  expect(button("back").disabled).toBe(false);

  click("back");
  expect(state.activeView).toBe("chat");
  expect(state.selectedId).toBe("b");
  click("back");
  expect(state.selectedId).toBe("a");
  expect((state.bots as unknown as Bot[])[0]!.threadId).toBe("t2");
  click("back");
  expect((state.bots as unknown as Bot[])[0]!.threadId).toBe("t1");
  expect(button("back").disabled).toBe(true);
  expect(button("forward").disabled).toBe(false);

  click("forward");
  click("forward");
  click("forward");
  expect(state.activeView).toBe("routines");
  expect(button("forward").disabled).toBe(true);
});

it("opening a new place after going back drops the places ahead", () => {
  render();
  dispatch({ type: "select", id: "b" });
  click("back");
  expect(state.selectedId).toBe("a");
  dispatch({ type: "showRoutines" });
  expect(button("forward").disabled).toBe(true);
  click("back");
  expect(state.selectedId).toBe("a");
  expect(state.activeView).toBe("chat");
});

it("waits for a room's conversation to arrive, and keeps the next one opened there if it never does", () => {
  render();
  dispatch({ type: "select", id: "room" });
  roomShows("r2");
  dispatch({ type: "select", id: "a" });
  roomShows("r1"); // Someone else moved the room back to r1 meanwhile.

  click("back");
  expect(sent.slice(-2)).toEqual([{ type: "select", id: "room" }, { type: "switchGroupTask", groupId: "room", threadId: "r2" }]);
  // The room still shows r1 while the switch is on its way: not a new place.
  expect(button("forward").disabled).toBe(false);

  // The switch failed; the person opens another conversation in the room.
  roomShows("r3");
  expect(button("forward").disabled).toBe(true);
  click("back");
  expect(sent.at(-1)).toEqual({ type: "switchGroupTask", groupId: "room", threadId: "r2" });
  roomShows("r2");
  expect(button("forward").disabled).toBe(false);
});

it("is off when the only place left to go back to is gone", () => {
  render();
  dispatch({ type: "select", id: "b" });
  expect(button("back").disabled).toBe(false);
  state = { ...state, bots: (state.bots as unknown as Bot[]).filter((bot) => bot.id !== "a") } as unknown as AppState;
  render();
  expect(button("back").disabled).toBe(true);
});

it("a conversation that fails to open is dropped: the same Back press goes on past it, Forward stays", () => {
  render();
  dispatch({ type: "switchTask", botId: "a", threadId: "t0" });
  dispatch({ type: "switchTask", botId: "a", threadId: "t1" });
  dispatch({ type: "switchTask", botId: "a", threadId: "t2" });
  dispatch({ type: "showRoutines" });
  click("back");
  slowSwitch = true;
  click("back");
  expect(sent.at(-1)).toEqual({ type: "switchTask", botId: "a", threadId: "t1" });
  expect((state.bots as unknown as Bot[])[0]!.switchingTo).toBe("t1");
  // The server could not open t1 (it was deleted): the bot keeps t2, and the press goes on to t0.
  failSwitch();
  expect(sent.at(-1)).toEqual({ type: "switchTask", botId: "a", threadId: "t0" });
  finishSwitch();
  slowSwitch = false;
  expect(button("forward").disabled).toBe(false);
  click("forward");
  expect((state.bots as unknown as Bot[])[0]!.threadId).toBe("t2");
  click("forward");
  expect(state.activeView).toBe("routines");
});

it("opening the conversation on screen while Back is still opening another keeps that other one in the history", () => {
  render();
  dispatch({ type: "switchTask", botId: "a", threadId: "t2" });
  dispatch({ type: "switchTask", botId: "a", threadId: "t3" });
  slowSwitch = true;
  click("back");
  expect((state.bots as unknown as Bot[])[0]!.switchingTo).toBe("t2");
  // Before t2 arrives, the person opens t3 again from the sidebar's activity list, which switches even to the
  // conversation on screen; that replaces the pending t2 request, and nothing failed.
  dispatch({ type: "switchTask", botId: "a", threadId: "t3" });
  finishSwitch();
  slowSwitch = false;
  expect((state.bots as unknown as Bot[])[0]!.threadId).toBe("t3");
  click("back");
  expect(sent.at(-1)).toEqual({ type: "switchTask", botId: "a", threadId: "t2" });
});

it("selecting the bot of the conversation on screen while Back is still opening another lets that one arrive", () => {
  render();
  dispatch({ type: "switchTask", botId: "a", threadId: "t2" });
  dispatch({ type: "switchTask", botId: "a", threadId: "t3" });
  slowSwitch = true;
  click("back");
  // The sidebar's thread row only selects the bot when its thread is the one on screen; t2 is still on its way.
  dispatch({ type: "select", id: "a" });
  finishSwitch();
  slowSwitch = false;
  expect((state.bots as unknown as Bot[])[0]!.threadId).toBe("t2");
  click("back");
  expect(sent.at(-1)).toEqual({ type: "switchTask", botId: "a", threadId: "t1" });
  click("forward");
  expect(sent.at(-1)).toEqual({ type: "switchTask", botId: "a", threadId: "t2" });
});

it("a failed open whose retry lands on the place on screen starts the next press from there", () => {
  render();
  // History t1, t2, t3, t2, on the last t2; t1 and t3 are deleted, the bot is still there.
  dispatch({ type: "switchTask", botId: "a", threadId: "t2" });
  dispatch({ type: "switchTask", botId: "a", threadId: "t3" });
  dispatch({ type: "switchTask", botId: "a", threadId: "t2" });
  slowSwitch = true;
  click("back");
  expect((state.bots as unknown as Bot[])[0]!.switchingTo).toBe("t3");
  // t3 fails; the press goes on to the earlier t2, which is already on screen.
  failSwitch();
  click("back");
  expect((state.bots as unknown as Bot[])[0]!.switchingTo).toBe("t1");
  failSwitch();
  slowSwitch = false;
  // t1 is dropped too: the history is the two t2 entries, on the first one, so Forward still has a place.
  expect(button("back").disabled).toBe(true);
  expect(button("forward").disabled).toBe(false);
});

it("a second press while the first is still opening goes back to the last place shown if it fails", () => {
  render();
  dispatch({ type: "switchTask", botId: "a", threadId: "t2" });
  dispatch({ type: "switchTask", botId: "a", threadId: "t3" });
  slowSwitch = true;
  click("back");
  expect((state.bots as unknown as Bot[])[0]!.switchingTo).toBe("t2");
  click("back");
  expect((state.bots as unknown as Bot[])[0]!.switchingTo).toBe("t1");
  failSwitch();
  slowSwitch = false;
  // The screen shows t3 again; t1 failed and is dropped, so Back opens t2.
  expect(button("forward").disabled).toBe(true);
  click("back");
  expect(sent.at(-1)).toEqual({ type: "switchTask", botId: "a", threadId: "t2" });
});

it("goes back to a blank new chat as a blank new chat, not the bot's last conversation", () => {
  render();
  dispatch({ type: "newTask", botId: "a", projectId: "p" });
  dispatch({ type: "showRoutines" });
  click("back");
  expect(sent.at(-1)).toEqual({ type: "newTask", botId: "a", projectId: "p" });
  expect(state.newChat?.botId).toBe("a");
});

it("keeps blank new chats for different projects of one bot apart", () => {
  render();
  dispatch({ type: "newTask", botId: "a", projectId: "p" });
  dispatch({ type: "newTask", botId: "a", projectId: "q" });
  dispatch({ type: "showRoutines" });
  click("back");
  expect(sent.at(-1)).toEqual({ type: "newTask", botId: "a", projectId: "q" });
  click("back");
  expect(sent.at(-1)).toEqual({ type: "newTask", botId: "a", projectId: "p" });
});
