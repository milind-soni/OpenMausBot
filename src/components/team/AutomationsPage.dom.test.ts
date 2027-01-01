// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RESULTS_JUST_ME } from "../../../shared/routines";
import type { AppTrigger } from "@/lib/app-triggers";
import type { Automation } from "@/lib/automations";
import type { RoutineRun, RoutineSchedule } from "@/lib/routines";

const f = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), admin: false }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: f.api }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: f.api }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => f.admin }));
const { ApiError } = await import("@/state/api");
const { BotEditorStore, initialState } = await import("@/state/store");
const { applyAppTriggerSnapshot } = await import("@/lib/app-triggers");
const { setLocale } = await import("@/lib/i18n");
const { pickOption, selectBehind } = await import("@/testing/select");
const { setTeamChats } = await import("@/state/team-chats");
const { AutomationsPage } = await import("./AutomationsPage");
const { AutomationsPage: BotAutomations } = await import("./BotAutomations");

const daily = (weekdays: number[], time = "09:00"): RoutineSchedule => ({ type: "daily", time, weekdays });
const auto = (id: string, extra: Partial<Automation> = {}): Automation => ({ kind: "schedule", id, name: id, botId: "triage", instructions: `do ${id}`, enabled: true, schedule: daily([1]), nextRunAt: 5, runs: [], ...extra });
const run = (status: RoutineRun["status"], extra: Partial<RoutineRun> = {}) => ({ id: `run-${status}`, routineId: "digest", status, scheduledFor: 1, createdAt: 1, ...extra }) as RoutineRun;
const bot = (id: string, extra: object = {}) => ({ id, name: id, messages: [], tasks: [], threadId: `${id}-main`, ...extra });
const BOTS = [bot("triage"), bot("payroll", { yourAccess: "view" })];
const actions = { error: "", errorFor: null as string | null, copied: null, busy: null, runNow: vi.fn(), cancelRun: vi.fn(), toggle: vi.fn(), copyAddress: vi.fn(), openRun: vi.fn() };
let host: HTMLDivElement, root: Root;

const settle = async () => { for (let at = 0; at < 8; at += 1) await act(async () => { await Promise.resolve(); }); };
const inStore = (children: ReactNode, state: object = {}) => {
  const value = { state: { ...initialState, hydrated: true, routinesLoadState: "ready", bots: BOTS, config: { team: { id: "acme", name: "Acme" } }, ...state }, dispatch: f.dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return createElement(BotEditorStore, { value: value as never, children });
};
const draw = async (all: Automation[], state: object = {}, acts: object = {}) => {
  await act(async () => root.render(inStore(createElement(AutomationsPage, { all, actions: { ...actions, ...acts } as never }), state)));
  await settle();
};
const press = async (target: Element | null | undefined) => { await act(async () => { target!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); }); await settle(); };
const row = (id: string) => host.querySelector(`[data-automation="${id}"]`)!;
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const menuOf = async (id: string) => {
  const button = row(id).querySelector('[aria-haspopup="menu"]');
  if (!button) return null;
  await press(button);
  return items().map((item) => item.textContent);
};
const choose = async (id: string, label: string) => { await menuOf(id); await press(items().find((item) => item.textContent === label)); };
const sheet = () => document.querySelector<HTMLElement>('[aria-modal="true"]');
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((each) => each.textContent === label);
const submit = async () => { await act(async () => { sheet()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }); await settle(); };
const type = (field: Element | null, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
  field!.dispatchEvent(new Event("input", { bubbles: true }));
});
const wrote = () => f.api.mock.calls.filter(([, init]) => init?.method && init.method !== "GET").map(([path, init]) => [init.method, path, init.body && JSON.parse(init.body)]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  f.admin = false;
  f.dispatch.mockReset();
  f.api.mockReset().mockImplementation(async (path: string) => (path.startsWith("/api/calendar-calls") ? { calls: [{ id: "call", name: "Launch call", botIds: ["triage"], schedule: daily([2]), nextRunAt: 9 }] } : { routine: { id: "new" } }));
  for (const act of Object.values(actions)) if (typeof act === "function") act.mockClear();
  setTeamChats({ teamId: "acme", member: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); setTeamChats(null); vi.unstubAllGlobals(); });

describe("the list", () => {
  it("offers what each person may do, and nothing they would be refused", async () => {
    const hook = auto("hook", { kind: "webhook", schedule: undefined });
    const all = [auto("mine"), auto("theirs", { mayChange: false }), auto("pay", { botId: "payroll", mayChange: false }), hook, auto("paused", { enabled: false })];
    await draw(all);
    expect(await menuOf("mine")).toEqual(["Run now", "Pause", "Delete"]);
    await press(items()[0]);
    expect(actions.runNow).toHaveBeenCalledWith(expect.objectContaining({ id: "mine" }));
    expect(await menuOf("theirs")).toEqual(["Run now"]);
    await press(items()[0]);
    expect(await menuOf("pay"), "may only see its bot").toBeNull();
    expect(await menuOf("hook"), "an admin's").toBeNull();
    expect(await menuOf("paused")).toEqual(["Run now", "Resume", "Delete"]);
    await press(items()[1]);
    expect(actions.toggle).toHaveBeenCalledWith(expect.objectContaining({ id: "paused" }));
    f.admin = true;
    await draw(all);
    expect(await menuOf("hook")).toEqual(["Run now", "Pause", expect.stringContaining("address"), "Delete"]);
  });
  it("says a failed run in its row", async () => {
    await draw([auto("digest", { runs: [run("failed")] })]);
    expect(row("digest").textContent).toContain("Last run failed");
  });
  it("shows an admin the calls set for later, which nobody else may read", async () => {
    await draw([auto("mine")]);
    expect(f.api).not.toHaveBeenCalled();
    f.admin = true;
    await draw([auto("mine")]);
    expect(host.querySelector('[data-automation-call="call"]')?.textContent).toContain("Launch call");
  });
  it("says under a call that its room did not open", async () => {
    f.admin = true;
    await draw([auto("mine")], { bots: [] });
    f.api.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await press(host.querySelector('[data-automation-call="call"] button'));
    expect(host.querySelector('[data-automation-call="call"] [role="alert"]')!.textContent).toBe("That didn't work. Try again.");
  });
  it("asks before it deletes, and the question stays with what went wrong until it is gone", async () => {
    await draw([auto("mine")]);
    await choose("mine", "Delete");
    expect([sheet()!.textContent, wrote()]).toEqual([expect.stringContaining("Delete mine?"), []]);
    for (const [cause, words] of [[new TypeError("Failed to fetch"), "That didn't work. Try again."], [new ApiError("Only Ada can delete this.", 403), "Only Ada can delete this."]] as const) {
      f.api.mockRejectedValueOnce(cause);
      await press(button("Delete", sheet()!));
      expect(sheet()!.querySelector('[role="alert"]')!.textContent).toBe(words);
    }
    expect(f.dispatch).not.toHaveBeenCalled();
    await press(button("Delete", sheet()!));
    expect(wrote().at(-1)).toEqual(["DELETE", "/api/routines/mine", undefined]);
    expect(f.dispatch).toHaveBeenCalledWith({ type: "routineDeleted", routineId: "mine" });
    expect(sheet()).toBeNull();
  });
  it("says a refusal under the row it was about", async () => {
    await draw([auto("mine"), auto("other")], {}, { error: "You can't run this now.", errorFor: "run:mine" });
    expect(row("mine").textContent).toContain("You can't run this now.");
    expect(row("other").textContent).not.toContain("You can't");
  });
  it("offers a sample, team import and a single new automation action when empty", async () => {
    await draw([]);
    expect([...host.querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Try Lead shortlist", "Import a team draft", "New automation"]);
    expect(host.querySelector("[data-list-empty] p")).not.toBeNull();
  });
  it("waits for the schedules before it shows anything, and says when they didn't load", async () => {
    const hook = auto("hook", { kind: "webhook", schedule: undefined });
    await draw([hook], { routinesLoadState: "loading" });
    expect([host.querySelector('[role="status"]') !== null, host.querySelector("[data-automation]")]).toEqual([true, null]);
    await draw([hook], { routinesLoadState: "error" });
    expect(row("hook")).not.toBeNull();
    f.api.mockResolvedValueOnce({ routines: [], runs: [] });
    await press(button("Try again", host));
    expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "routinesHydrated" }));
  });
  it("writes a schedule in the words its bot's own page has", async () => {
    const schedule = daily([1], "10:00"), botRoutines = [{ id: "weekly", botId: "triage", name: "weekly", prompt: "do weekly", enabled: true, schedule, nextRunAt: 5 }];
    await draw([auto("weekly", { schedule })]);
    expect(row("weekly").textContent).toContain("Every Monday at 10 AM");
    await act(async () => root.render(inStore(createElement(BotAutomations, { bot: BOTS[0], derived: { botRoutines }, reach: {} } as never))));
    expect(host.querySelector('[data-bot-item="routine:weekly"]')!.textContent).toContain("Every Monday at 10 AM");
  });
  it("opens the one a link asked for, and never the calendar", async () => {
    await draw([auto("mine"), auto("other")], { routinesFocus: { view: "calendar", routineId: "other" } });
    expect(sheet()!.dataset.automationSheet).toBe("other");
    expect(f.dispatch).toHaveBeenCalledWith({ type: "showRoutines", view: "list" });
  });
});

describe("one automation", () => {
  const open = async (one: Automation, state = {}) => { await draw([one], state); await press(row(one.id).querySelector("button")); };
  it("sends only what was changed", async () => {
    await open(auto("digest"));
    await type(sheet()!.querySelector("input"), "Morning digest");
    await submit();
    expect(wrote()).toEqual([["PATCH", "/api/routines/digest", { name: "Morning digest" }]]);
    expect(sheet()).toBeNull();
  });
  it("closes without writing when nothing was changed", async () => {
    await open(auto("digest"));
    await submit();
    expect([wrote(), sheet()]).toEqual([[], null]);
  });
  it("changes when it runs", async () => {
    await open(auto("digest"));
    await type(sheet()!.querySelector('input[type="time"]'), "16:30");
    await submit();
    expect(wrote()).toEqual([["PATCH", "/api/routines/digest", { schedule: daily([1], "16:30") }]]);
  });
  it("stays open with the reason when it was refused, or says that it did not save", async () => {
    await open(auto("digest"));
    await type(sheet()!.querySelector("textarea"), "something else");
    for (const [cause, words] of [[new ApiError("Not now.", 409), "Not now."], [new TypeError("Failed to fetch"), "That didn't save."]] as const) {
      f.api.mockRejectedValueOnce(cause);
      await submit();
      expect(sheet()!.querySelector('[role="alert"]')?.textContent).toBe(words);
    }
  });
  it("lets an admin move an app's automation to another account when its own isn't connected any more", async () => {
    const trigger = { id: "replies", name: "replies", botId: "triage", prompt: "do replies", enabled: true, app: "gmail", appName: "Gmail", event: "GMAIL_NEW_MESSAGE", eventName: "New message", accountId: "ca_1", accountLabel: "sales", problem: { kind: "reconnect", at: 1, chooseAccount: true } } as AppTrigger;
    applyAppTriggerSnapshot({ triggers: [trigger], attempts: [], service: { available: true, changesAccount: true } });
    f.api.mockImplementation(async (path: string) => (path.startsWith("/api/app-triggers/events") ? { apps: [{ app: "gmail", name: "Gmail", accounts: ["ca_2", "ca_3"].map((id) => ({ id, name: "help@acme.com" })), events: [] }], notConnected: [] } : { trigger }));
    f.admin = true;
    await open(auto("replies", { kind: "app", schedule: undefined, appTrigger: trigger }));
    expect(sheet()!.querySelector("[data-automation-reason]")!.textContent).toContain("Choose another one.");
    const picker = sheet()!.querySelector('[data-select-trigger][aria-label="Account"]');
    expect([...selectBehind(picker)!.options].map((option) => option.textContent)).toEqual(["sales (not available)", "help@acme.com (ca_2)", "help@acme.com (ca_3)"]);
    await pickOption(picker!, "ca_2");
    await submit();
    expect(wrote()).toEqual([["PATCH", "/api/app-triggers/replies", { account: "ca_2" }]]);
  });
  it("says that the other accounts can't be read, and reads them again", async () => {
    const trigger = { id: "replies", name: "replies", botId: "triage", prompt: "do replies", enabled: true, app: "gmail", appName: "Gmail", event: "GMAIL_NEW_MESSAGE", eventName: "New message", accountId: "ca_1", accountLabel: "sales", problem: { kind: "reconnect", at: 1, chooseAccount: true } } as AppTrigger;
    applyAppTriggerSnapshot({ triggers: [trigger], attempts: [], service: { available: true, changesAccount: true } });
    let accounts: Array<{ id: string; alias: string }> | null = null;
    f.api.mockImplementation(async (path: string) => {
      if (!path.startsWith("/api/app-triggers/events")) return { trigger };
      if (!accounts) throw new TypeError("Failed to fetch");
      return { apps: [{ app: "gmail", name: "Gmail", accounts, events: [] }], notConnected: [] };
    });
    f.admin = true;
    await open(auto("replies", { kind: "app", schedule: undefined, appTrigger: trigger }));
    expect(sheet()!.querySelector('[role="alert"]')?.textContent).toBe("Couldn't read your Gmail accounts. Try again");
    accounts = [{ id: "ca_2", alias: "support" }];
    await press(button("Try again", sheet()!));
    expect(sheet()!.querySelector('[role="alert"]')).toBeNull();
    expect(sheet()!.querySelector('[data-select-trigger][aria-label="Account"]')).not.toBeNull();
  });
  it("is words and Done for whoever may only see it", async () => {
    await open(auto("pay", { botId: "payroll", mayChange: false }));
    expect(sheet()!.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect(sheet()!.textContent).toContain("do pay");
    expect([...sheet()!.querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Done"]);
  });
  it("says why it does not run: its bot is paused, or what the app itself paused it for", async () => {
    const past = 5, once = auto("pay", { botId: "payroll", mayChange: false, schedule: { type: "once", at: past }, nextRunAt: past });
    await open(once, { config: { heldBots: ["payroll"] } });
    const why = () => sheet()!.querySelector("[data-automation-reason]")?.textContent;
    expect([why(), sheet()!.textContent!.includes(" at ")], "and no time that is over").toEqual(["Waiting for payroll to resume", false]);
    await press(button("Done", sheet()!));
    await open(auto("digest", { enabled: false }), { routines: [{ id: "digest", botId: "triage", enabled: false, heldFor: "no_engine" }] });
    expect(why()).toContain("none of your AI accounts is signed in");
  });
  it("shows all four recent cycles required for weekly review", async () => {
    const runs = Array.from({ length: 5 }, (_, i) => run("completed", { id: "cycle-" + i }));
    await open(auto("digest", { runs }));
    expect(sheet()!.querySelectorAll("[data-automation-run]")).toHaveLength(4);
  });
  it("shows why a run failed, opens it, and counts it as seen", async () => {
    await open(auto("digest", { runs: [run("failed", { error: "The site is down.", threadId: "t1" })] }));
    expect(f.dispatch).toHaveBeenCalledWith({ type: "markRoutineRunSeen", runId: "run-failed" });
    await press(sheet()!.querySelector("[data-automation-run]"));
    expect(actions.openRun).toHaveBeenCalledWith(expect.objectContaining({ id: "digest" }), expect.objectContaining({ id: "run-failed" }));
  });
});

describe("a new one", () => {
  const ask = async (words: string) => {
    await press(button("New", host));
    await type(sheet()!.querySelector("textarea"), words);
  };
  it("is asked of the bot in the person's own conversation, made when they have none, never in the team's chat", async () => {
    f.api.mockResolvedValueOnce({ task: { threadId: "own" } });
    await draw([auto("mine")]);
    await ask("Every Friday, list what is open");
    await submit();
    expect(wrote()).toEqual([["POST", "/api/bots/triage/tasks", {}]]);
    expect(f.dispatch).toHaveBeenCalledWith({ type: "send", botId: "triage", text: "Every Friday, list what is open", threadId: "own" });
    expect(sheet()).toBeNull();
  });
  it("is not sent anywhere while it isn't known which conversations are theirs", async () => {
    setTeamChats(null);
    await draw([auto("mine")]);
    await ask("Every Friday, list what is open");
    await submit();
    expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send" }));
    expect(sheet()!.querySelector('[role="alert"]')).not.toBeNull();
  });
  it("can be set up by hand, for the person alone", async () => {
    await draw([auto("mine")]);
    await press(button("New", host));
    await press(button("Set it up yourself"));
    await type(sheet()!.querySelector("textarea"), "Water the plants");
    await submit();
    expect(wrote()).toEqual([["POST", "/api/routines", expect.objectContaining({ prompt: "Water the plants", botId: "triage", schedule: daily([1, 2, 3, 4, 5]) })]]);
    expect(wrote()[0]![2].resultsThreadId, "never the team's chat").toBe(RESULTS_JUST_ME);
    expect(sheet()).toBeNull();
  });
  it("keeps the words when it could not be made, and says so plainly", async () => {
    await draw([auto("mine")]);
    await ask("Every Friday, list what is open");
    f.api.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await submit();
    expect(sheet()!.querySelector("textarea")!.value).toBe("Every Friday, list what is open");
    expect(sheet()!.querySelector('[role="alert"]')!.textContent).toBe("That didn't work. Try again.");
  });
  it("offers no bot that is nowhere else on the team", async () => {
    await draw([auto("mine")], { bots: [...BOTS, bot("starter", { chiefOfStaff: true })] });
    await press(button("New", host));
    expect([...selectBehind(sheet()!.querySelector("[data-select-trigger]"))!.options].map((one) => one.value)).toEqual(["triage", "payroll"]);
  });
  it("waits for words", async () => {
    await draw([auto("mine")]);
    await press(button("New", host));
    expect(button("Set it up")!.disabled).toBe(true);
  });
});
