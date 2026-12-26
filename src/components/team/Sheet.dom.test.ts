// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { Sheet, type SheetAction } from "./Sheet";
import { TeamHeader } from "./TeamHeader";

let host: HTMLDivElement, root: Root;
const onClose = vi.fn(), onPress = vi.fn();
const draw = (action?: SheetAction) => act(async () => root.render(createElement(Sheet, { title: "Create a bot", onClose, action, children: createElement("input", { "aria-label": "Name" }) })));
const button = (name: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  onClose.mockReset();
  onPress.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("asks with one action, which waits until it can be done", async () => {
  await draw({ label: "Create", onPress, disabled: true });
  const dialog = document.querySelector<HTMLFormElement>('[role="dialog"]')!;
  expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("Create a bot");
  expect(button("Create")?.hasAttribute("disabled")).toBe(true);
  await act(async () => dialog.requestSubmit());
  expect(onPress).not.toHaveBeenCalled();
  await draw({ label: "Create", onPress });
  await act(async () => button("Create")!.click());
  expect(onPress).toHaveBeenCalledTimes(1);
  await act(async () => button("Cancel")!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("without an action only says Done", async () => {
  await draw();
  expect([...document.querySelectorAll("button")].map((candidate) => candidate.textContent)).toEqual(["Done"]);
  await act(async () => button("Done")!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("puts who a screen is with in the middle of its header, and one control at the end", async () => {
  await act(async () => root.render(createElement(TeamHeader, { end: createElement("b", null, "Share"), children: "Prod triage" })));
  expect([...host.querySelector("header")!.children].map((column) => column.textContent)).toEqual(["", "Prod triage", "Share"]);
});
