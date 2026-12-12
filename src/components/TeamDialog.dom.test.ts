// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), state: null as unknown, ask: null as ((department: string | undefined) => Promise<unknown>) | null,
  calls: [] as Array<[string, unknown]> }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: async (path: string, init?: RequestInit) => { fixture.calls.push([path, init?.body ? JSON.parse(String(init.body)) : null]); return { sections: ["Marketing", "Engineering"], bots: [] }; },
    useStore: () => ({ state: fixture.state ?? original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/new-bot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/new-bot")>(),
  setNewBotNameAsker: (ask: typeof fixture.ask) => { fixture.ask = ask; },
}));

const { initialState } = await import("@/state/store");
const { TeamDialog } = await import("./TeamDialog");
const { NewBotNameHost } = await import("./NewBotName");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-main`, name, title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "claude", model: "test" }, messages: [], ...extra,
} as Bot);
const BOTS = [bot("seedling", "Seedling"), bot("mine", "MausBot", { defaultBot: { person: "olive@acme.test" } as never }), bot("forge", "Forge", { section: "Engineering" })];
const acme = (): AppState => ({ ...initialState, config: { team: { id: "acme", name: "Acme" } }, bots: BOTS, sections: ["Marketing", "Engineering"] }) as unknown as AppState;

let root: Root;
let host: HTMLElement;
const draw = (element: ReturnType<typeof createElement>) => act(() => root.render(element));
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  fixture.state = acme();
  fixture.dispatch.mockReset();
  fixture.calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("a department's dialogs", () => {
  it("creates a child under the requested parent and moves a department from its rename dialog", async () => {
    draw(createElement(TeamDialog, { key: "create", parent: "Marketing", onClose: () => {} }));
    const name = document.querySelector<HTMLInputElement>("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Pediatrics");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Create department")!.click(); });
    expect(fixture.calls[0]).toEqual(["/api/sidebar-sections", { name: "Pediatrics", botIds: [], parent: "Marketing" }]);

    fixture.state = { ...acme(), sections: ["Marketing", "Engineering", "Leaf"], departmentMeta: { members: {}, coordination: { enabled: false, mode: "all" }, parents: { Engineering: "Marketing", Leaf: "Engineering" } } } as AppState;
    fixture.calls.length = 0;
    draw(createElement(TeamDialog, { key: "rename", section: "Engineering", rename: true, onClose: () => {} }));
    const select = document.querySelector<HTMLSelectElement>("select[data-select-native]")!;
    const trigger = document.querySelector<HTMLButtonElement>('[data-select-trigger][aria-label="Move to department"]')!;
    expect([...select.options].map(option => option.value)).toEqual(["", "Marketing"]);
    expect(select.value).toBe("Marketing");
    expect(select.getAttribute("aria-hidden")).toBe("true");
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    act(() => trigger.click());
    const rootOption = document.querySelector<HTMLElement>('[role="option"][data-value=""]')!;
    act(() => rootOption.click());
    expect(select.value).toBe("");
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Save name")!.click(); });
    expect(fixture.calls[0]).toEqual(["/api/sidebar-sections?section=Engineering", { name: "Engineering", parent: null }]);
  });

  it("offer every bot but the person's own MausBot, as square checkboxes, with no warning and no General", () => {
    draw(createElement(TeamDialog, { section: "Marketing", onClose: () => {} }));
    const boxes = [...document.querySelectorAll<HTMLElement>('[role="checkbox"]')];
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual(["Seedling", "Forge"]);
    expect(boxes[0]!.querySelector("span.rounded-md"), "a multi-select draws square boxes").not.toBeNull();
    expect(text()).not.toContain("changes who they can work with");
    expect(text()).not.toContain("General");
    expect(text()).toContain("Unchecked bots have no department.");

    draw(createElement(TeamDialog, { onClose: () => {} }));
    expect([...document.querySelectorAll('[role="checkbox"]')].map((box) => box.getAttribute("aria-label"))).toEqual(["Seedling", "Forge"]);
    expect(text()).not.toContain("changes who they can work with");
  });

  it("does not reverse another client's parent move when the parent control was untouched", async () => {
    fixture.state = { ...acme(), departmentMeta: { members: {}, coordination: { enabled: false, mode: "all" }, parents: { Engineering: "Marketing" } } } as AppState;
    draw(createElement(TeamDialog, { key: "rename-stable", section: "Engineering", rename: true, onClose: () => {} }));
    const current = fixture.state as AppState;
    fixture.state = { ...current, departmentMeta: { ...current.departmentMeta, parents: { Engineering: "Sales" } } };
    draw(createElement(TeamDialog, { key: "rename-stable", section: "Engineering", rename: true, onClose: () => {} }));
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Save name")!.click(); });
    expect(fixture.calls[0]).toEqual(["/api/sidebar-sections?section=Engineering", { name: "Engineering" }]);
  });

  it("New bot closes the department's dialog and makes the bot in that department, with no dialog left behind", () => {
    const onClose = vi.fn();
    draw(createElement(TeamDialog, { section: "Marketing", onClose }));
    const newBot = [...document.querySelectorAll("button")].find((button) => button.textContent === "New bot")!;
    act(() => newBot.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newBot", section: "Marketing" });
    expect(fixture.calls, "nothing to save first").toEqual([]);
  });

  it("saves the ticks already made before New bot closes the dialog, so none are lost", async () => {
    const onClose = vi.fn();
    draw(createElement(TeamDialog, { section: "Marketing", onClose }));
    act(() => document.querySelector<HTMLElement>('[role="checkbox"][aria-label="Seedling"]')!.click());
    const newBot = [...document.querySelectorAll("button")].find((button) => button.textContent === "New bot")!;
    await act(async () => { newBot.click(); });
    expect(fixture.calls).toEqual([["/api/sidebar-sections?section=Marketing", { addBotIds: ["seedling"], removeBotIds: [] }]]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "newBot", section: "Marketing" });
  });
});

describe("New bot's own small dialog", () => {
  const ask = async (department: string | undefined) => {
    draw(createElement(NewBotNameHost));
    let answered: unknown = "pending";
    await act(async () => { void fixture.ask!(department).then((value) => { answered = value; }); });
    return () => answered;
  };

  it("says who can use it: the department by default, then Everyone, then Only me, which files it outside the department", async () => {
    const answer = await ask("Marketing");
    const dialog = document.querySelector<HTMLElement>("[data-new-bot-name]")!;
    expect(dialog.querySelector("h2")?.textContent).toBe("New bot in Marketing");
    const select = dialog.querySelector<HTMLSelectElement>("select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["People in Marketing", "Everyone in Acme", "Only me"]);
    expect(select.value).toBe("department");
    expect(dialog.querySelector("[data-new-bot-outside]")).toBeNull();
    act(() => {
      select.value = "me";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dialog.querySelector("[data-new-bot-outside]")?.textContent).toBe("Only you can use it, so it won't be in Marketing.");
    const input = dialog.querySelector<HTMLInputElement>("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Echo");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
    expect(answer()).toEqual({ name: "Echo", audience: "me" });
    expect(document.querySelector("[data-new-bot-name]"), "it closes on Create").toBeNull();
  });

  it("outside a department offers Only me, the default, and Everyone", async () => {
    await ask(undefined);
    const select = document.querySelector<HTMLSelectElement>("[data-new-bot-name] select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Only me", "Everyone in Acme"]);
    expect(select.value).toBe("me");
    expect(document.querySelector("[data-new-bot-name] h2")?.textContent).toBe("New bot");
  });
});
