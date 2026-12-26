// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { NewBotAnswer, NewBotLook } from "@/lib/new-bot";
import type { AppState, Bot } from "@/state/store";
import { OPEN_TEAM_RULES } from "../../../shared/team-rules";

type Ask = (department: string | undefined, look?: NewBotLook) => Promise<NewBotAnswer | null>;
const asker = vi.hoisted(() => ({ ask: null as Ask | null }));
vi.mock("@/lib/new-bot", async (original) => ({ ...await original<typeof import("@/lib/new-bot")>(), setNewBotNameAsker: (ask: Ask | null) => { asker.ask = ask; } }));

const { NewBotNameHost } = await import("../NewBotName");
const { CreateBotDialog } = await import("../lazy-views");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");

let host: HTMLDivElement, root: Root;
const draw = (teamLayout: boolean, teamRules = OPEN_TEAM_RULES) => act(async () => {
  const state = { ...initialState, bots: [{ id: "a", color: "green" } as Bot], config: { team: { id: "acme", name: "Acme" }, features: { teamLayout }, teamRules } } as unknown as AppState;
  root.render(createElement(BotEditorStore, {
    value: { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }, children: createElement(NewBotNameHost),
  }));
});
const ask = async (department?: string, look?: NewBotLook) => {
  const answers: Array<NewBotAnswer | null> = [];
  await act(async () => { void asker.ask!(department, look).then((answer) => answers.push(answer)); });
  return answers;
};
const dialog = () => document.querySelector<HTMLFormElement>("[data-create-bot]");
const field = () => dialog()!.querySelector<HTMLInputElement>("input:not([type=radio])")!;
const kinds = () => [...dialog()!.querySelectorAll<HTMLInputElement>("input[type=radio]")];
const submit = () => dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const face = () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Change its look"]')!;
const chosen = () => dialog()!.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("aria-label");
const type = (name: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), name);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  await CreateBotDialog.preload();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("asks in the team layout only; elsewhere New bot keeps its own dialog", async () => {
  await draw(false);
  await ask();
  expect(dialog()).toBeNull();
  expect(document.querySelector("[data-new-bot-name]")).not.toBeNull();
  await draw(true);
  expect(dialog()?.textContent).toContain("Create a bot");
  expect(document.querySelector("[data-new-bot-name]")).toBeNull();
});

it("starts in the name, on a personal bot, and waits for a name", async () => {
  await draw(true);
  const answers = await ask();
  expect(document.activeElement).toBe(field());
  expect(kinds().map((kind) => [kind.getAttribute("aria-label"), kind.checked])).toEqual([["Personal assistant", true], ["Teammate", false]]);
  expect(document.getElementById(kinds()[1]!.getAttribute("aria-describedby")!)?.textContent).toBe("Everyone in Acme can use it. You decide who can change it.");
  await type("   ");
  expect(submit().disabled).toBe(true);
  await type(" Prod triage ");
  await act(async () => kinds()[1]!.click());
  await act(async () => dialog()!.requestSubmit());
  expect(answers).toEqual([expect.objectContaining({ name: "Prod triage", audience: "everyone", color: expect.any(String) })]);
  expect(answers[0]!.color, "the one bot here is green").not.toBe("green");
});

it("in a department is for that department's people first, and Personal is still one press away", async () => {
  await draw(true);
  const answers = await ask("Marketing");
  expect(kinds()[1]!.checked).toBe(true);
  expect(dialog()!.textContent).toContain("Everyone in Marketing can use it.");
  await type("Echo");
  await act(async () => submit().click());
  expect(answers[0]).toMatchObject({ audience: "department" });
});

it("asks for a name alone where only admins open a bot to others, a department's included", async () => {
  await draw(true, { ...OPEN_TEAM_RULES, shareWithEveryone: "admins" });
  const answers = await ask("Marketing");
  expect(kinds()).toEqual([]);
  expect(dialog()!.textContent).not.toContain("You can always change this later.");
  await type("Echo");
  await act(async () => submit().click());
  expect(answers[0]).toMatchObject({ name: "Echo", audience: "me" });
});

it("changes the colour from the face, by arrow keys or a press, and Escape closes only the colours", async () => {
  await draw(true);
  const answers = await ask(undefined, { color: "blue" });
  await type("Echo");
  await act(async () => face().click());
  expect(chosen()).toBe("Blue");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Blue");
  await press("ArrowRight");
  expect(chosen()).toBe("Red");
  await press("ArrowDown");
  expect(chosen()).toBe("Teal");
  await press("Escape");
  expect(face().getAttribute("aria-expanded")).toBe("false");
  expect([field().value, answers]).toEqual(["Echo", []]);
  await act(async () => face().click());
  await act(async () => dialog()!.querySelector<HTMLElement>('[aria-label="Pink"]')!.click());
  expect(face().getAttribute("aria-expanded")).toBe("false");
  await act(async () => submit().click());
  expect(answers[0]).toMatchObject({ color: "pink" });
});

it("leaves the look the defaults give a bot alone until a colour is picked", async () => {
  await draw(true);
  const answers = await ask(undefined, { color: "blue" });
  await type("Echo");
  await act(async () => submit().click());
  expect(answers[0]).not.toHaveProperty("color");
});

it("is busy while the bot is made, says a failure without losing the name, and closes when told", async () => {
  await draw(true);
  const [answers] = [await ask()];
  await type("Echo");
  await act(async () => submit().click());
  expect([submit().textContent, submit().disabled]).toEqual(["Creating…", true]);
  await act(async () => dialog()!.requestSubmit());
  expect(answers).toHaveLength(1);
  const next: Array<NewBotAnswer | null> = [];
  await act(async () => { void answers[0]!.dialog!.retry("Couldn't make a new bot: offline")!.then((answer) => next.push(answer)); });
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe("Couldn't make a new bot: offline");
  expect([field().value, submit().textContent, submit().disabled]).toEqual(["Echo", "Create", false]);
  await act(async () => submit().click());
  expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
  let watched: boolean | undefined;
  await act(async () => { watched = next[0]!.dialog!.close(); });
  expect(watched).toBe(true);
  expect(dialog()).toBeNull();
});

it("can be closed while the bot is made, and then says so", async () => {
  await draw(true);
  const answers = await ask();
  await type("Echo");
  await act(async () => submit().click());
  await act(async () => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click());
  expect(dialog()).toBeNull();
  expect(answers[0]!.dialog!.retry("offline")).toBeNull();
  expect(answers[0]!.dialog!.close()).toBe(false);
});
