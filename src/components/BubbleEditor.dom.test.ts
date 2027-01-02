// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const layout = vi.hoisted(() => ({ on: true }));
vi.mock("@/lib/team-shell", () => ({ useTeamShell: () => layout.on }));

const { BubbleEditor } = await import("./BubbleEditor");
const { setLocale } = await import("@/lib/i18n");

let host: HTMLElement, root: Root;
const onCancel = vi.fn(), onSubmit = vi.fn();
const field = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit message"]')!;
const composer = () => host.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')!;
const button = (words: string) => [...host.querySelectorAll("button")].find((one) => one.textContent === words)!;
const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(done)); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  Object.assign(layout, { on: true });
  for (const fn of [onCancel, onSubmit]) fn.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const draw = () => act(async () => root.render(createElement("div", null,
  createElement(BubbleEditor, { threadId: "t1", messageId: "m1", initial: "Book it", onCancel, onSubmit }), createElement("div", { "data-tour": "composer" }, createElement("textarea")))));

it("names its field and gives the focus to the composer when the edit is over", async () => {
  await draw();
  expect(document.activeElement).toBe(field());
  await act(async () => { field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await frame();
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(composer());
  field().focus();
  await act(async () => button("Send").click());
  await frame();
  expect(onSubmit).toHaveBeenCalledWith("Book it");
  expect(document.activeElement).toBe(composer());
});

it("leaves the focus where it was outside a team's layout", async () => {
  layout.on = false;
  await draw();
  await act(async () => button("Cancel").click());
  await frame();
  expect(document.activeElement).toBe(field());
});
