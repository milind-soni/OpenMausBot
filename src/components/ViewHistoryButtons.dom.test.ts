// @vitest-environment happy-dom
import { createElement, Fragment } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { resetViewHistory, useRecordViewHistory } from "@/hooks/use-view-history";
import { setLocale } from "@/lib/i18n";
import type { Action, AppState } from "@/state/store";
import { ViewHistoryButtons } from "./ViewHistoryButtons";

type Bot = { id: string; threadId: string; switchingTo?: string };
let state: AppState;
let host: HTMLDivElement;
let root: Root;
const sent: Action[] = [];

/** The few store actions Back and Forward send, done the way the store does them. */
function dispatch(action: Action): void {
  sent.push(action);
  const bots = state.bots as unknown as Bot[];
  if (action.type === "select") state = { ...state, activeView: "chat", selectedId: action.id };
  else if (action.type === "switchTask") state = { ...state, activeView: "chat", selectedId: action.botId, bots: bots.map((bot) => bot.id === action.botId ? { ...bot, threadId: action.threadId } : bot) } as unknown as AppState;
  else if (action.type === "showRoutines") state = { ...state, activeView: "routines" };
  render();
}

function Harness() {
  useRecordViewHistory(state, dispatch);
  return createElement(Fragment, null, createElement(ViewHistoryButtons));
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
  state = { activeView: "chat", selectedId: "a", bots: [{ id: "a", threadId: "t1" }, { id: "b", threadId: "u1" }], groups: [] } as unknown as AppState;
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
