// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppState, Bot } from "@/state/store";

const server = vi.hoisted(() => ({ calls: [] as string[], fail: null as Error | null }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: vi.fn(async (path: string) => {
  server.calls.push(path);
  if (server.fail) throw server.fail;
  return { asked: [{ email: "ada@acme.test", name: "Ada Reyes" }] };
}) }));

const { ApiError, initialState, reducer, StoreContext } = await import("@/state/store");
const { setTeamPeople } = await import("@/state/team-people");
const { NewConversationInstead } = await import("../NewConversationInstead");

const payroll = { id: "payroll", name: "Payroll", threadId: "t", createdBy: "ada@acme.test", yourAccess: "view", tasks: [], messages: [] } as unknown as Bot;
let root: Root;
const draw = (bot?: Bot, onNew: () => void = () => {}) => act(async () => root.render(createElement(StoreContext.Provider, { value: {
  state: { ...initialState, config: { team: { id: "acme", name: "Acme", role: "member" }, features: { teamLayout: true } } } as unknown as AppState,
  dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(NewConversationInstead, { bot, onNew }))));
const words = () => document.querySelector('[data-testid="view-only-composer"]')!.textContent;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  server.calls = []; server.fail = null;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => setTeamPeople({ people: [{ email: "ada@acme.test", name: "Ada Reyes", role: "admin" }], me: null, admin: false, needsYou: [] } as never));
});
afterEach(async () => {
  await act(async () => { root.unmount(); setTeamPeople(null); });
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("offers a Cloud guest a new conversation in one click, with no dialog", async () => {
  const onNew = vi.fn();
  await draw(undefined, onNew);
  const composer = document.querySelector('[data-testid="cloud-guest-composer"]')!;
  expect(composer.textContent).toContain("You can only write in conversations you started on this Cloud.");
  expect(composer.querySelector("textarea")).toBeNull();
  const button = composer.querySelector("button")!;
  expect(button.textContent).toBe("New conversation");
  await act(async () => button.click());
  expect(onNew).toHaveBeenCalledOnce();
});

it("says what a viewer may do with one button, and who was asked for as long as nobody answered", async () => {
  await draw(payroll);
  expect(words()).toBe("You can view Payroll, not use it.Ask to use it");
  await act(async () => document.querySelector<HTMLElement>("[data-ask-to-chat]")!.click());
  expect(server.calls).toEqual(["/api/bots/payroll/access-request"]);
  expect(words()).toBe("You can view Payroll, not use it.You asked Ada Reyes.");
  await draw({ ...payroll, accessAsked: ["Ada Reyes"] });
  expect(words()).toBe("You can view Payroll, not use it.You asked Ada Reyes.");
  await draw(payroll);
  expect(words(), "Not now: they may ask again").toBe("You can view Payroll, not use it.Ask to use it");
});

it("says when the asking did not go through, in the server's words when it refused", async () => {
  await draw(payroll);
  const ask = async (failure: Error) => {
    server.fail = failure;
    await act(async () => document.querySelector<HTMLElement>("[data-ask-to-chat]")!.click());
    return document.querySelector('[role="alert"]')?.textContent;
  };
  expect(await ask(new TypeError("Failed to fetch"))).toBe("That didn't work. Try again.");
  expect(await ask(new ApiError("You asked already.", 409))).toBe("You asked already.");
});

it("says so on a page that only just opened", async () => {
  await draw({ ...payroll, accessAsked: ["Ada Reyes", "Olive Park"] });
  expect(words()).toBe("You can view Payroll, not use it.You asked the admins.");
});

it("lets go of who was asked with the bot's next copy", () => {
  const asked = reducer({ ...initialState, bots: [payroll] }, { type: "botPatched", bot: { ...payroll, accessAsked: ["Ada Reyes"] } });
  expect(asked.bots[0]!.accessAsked).toEqual(["Ada Reyes"]);
  expect(reducer(asked, { type: "botPatched", bot: { ...payroll } }).bots[0]!.accessAsked).toBeUndefined();
});
