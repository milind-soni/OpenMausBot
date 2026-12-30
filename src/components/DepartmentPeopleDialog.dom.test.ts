// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changedPeople, type DepartmentPeopleChange } from "../../shared/department-people";
import type { DepartmentPerson } from "../../shared/departments";
import { setLocale } from "@/lib/i18n";

type Meta = { members: Record<string, DepartmentPerson[]> };
let state: { departmentMeta: Meta; config: { team: boolean } };
const listeners = new Set<() => void>();
const dispatch = vi.fn((action: { type: string; departmentMeta: Meta }) => {
  state = { ...state, departmentMeta: action.departmentMeta };
  for (const listener of listeners) listener();
});
vi.mock("@/state/store-select", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    sameFields: () => false,
    useStoreDispatch: () => dispatch,
    useStoreSelector: <T,>(pick: (s: typeof state) => T) => {
      useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => state);
      return pick(state);
    },
  };
});
const ORGANIZATION = [
  { email: "priya@northwind.test", name: "Priya Shah" },
  { email: "grace@northwind.test", name: "Grace Kim" },
  { email: "leo@northwind.test", name: "Leo Martins" },
];
vi.mock("@/state/store", () => ({ api: vi.fn(async () => ({ people: ORGANIZATION })) }));
const save = vi.fn();
vi.mock("@/lib/department-api", () => ({ changeDepartmentMembers: (...args: unknown[]) => save(...args) }));
const { DepartmentPeopleDialog } = await import("./DepartmentPeopleDialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SALES: DepartmentPerson[] = [
  { id: "priya@northwind.test", name: "Priya Shah", email: "priya@northwind.test", role: "Account lead", lead: true },
  { id: "grace@northwind.test", name: "Grace Kim", email: "grace@northwind.test" },
  { id: "nina.patel@northwind.test", name: "Nina Patel", email: "nina.patel@northwind.test" },
];
let root: Root;
const onClose = vi.fn();

beforeEach(async () => {
  setLocale("en");
  state = { departmentMeta: { members: { Sales: SALES } }, config: { team: true } };
  save.mockReset().mockImplementation(async (section: string, change: DepartmentPeopleChange) => ({ departmentMeta: { members: { [section]: changedPeople(state.departmentMeta.members[section]!, change) } } }));
  dispatch.mockClear();
  onClose.mockClear();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(DepartmentPeopleDialog, { section: "Sales", onClose })); });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-person-row]")].map((row) => row.dataset.personRow);
const row = (key: string) => document.querySelector<HTMLElement>(`[data-person-row="${key}"]`)!;
const field = () => document.querySelector<HTMLInputElement>("[data-people-add]")!;
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const keyOn = (target: Element, key: string) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const press = (key: string) => keyOn(field(), key);
const menu = () => document.querySelector('[role="menu"]');
async function pick(key: string, label: string) {
  await act(async () => { row(key).querySelector<HTMLButtonElement>("button")!.click(); });
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent?.includes(label));
  if (!item) throw new Error(`no "${label}" in the menu`);
  await act(async () => { item.click(); });
}

it("lists only the department's people, with a quiet Lead, title and Invited, and no checkboxes or Save", () => {
  expect(rows()).toEqual(SALES.map((person) => person.id));
  expect(row("priya@northwind.test").textContent).toContain("Priya Shah· Account lead");
  expect(row("priya@northwind.test").querySelector("[data-person-lead-label]")?.textContent).toBe("Lead");
  expect(row("grace@northwind.test").querySelector("[data-person-lead-label]")).toBeNull();
  expect(row("nina.patel@northwind.test").querySelector("[data-person-invited-label]")?.textContent).toBe("Invited");
  expect(row("grace@northwind.test").querySelector("[data-person-invited-label]")).toBeNull();
  expect(document.querySelector('[role="checkbox"]')).toBeNull();
  expect([...document.querySelectorAll("button")].map((button) => button.textContent?.trim())).not.toContain("Save");
  expect(document.querySelector("[data-people-count]")?.textContent).toBe("3 people");
});

it("suggests an Organization member who is not in it yet and adds them with a click, saving at once", async () => {
  await type("le");
  expect([...document.querySelectorAll<HTMLElement>("[data-people-choice]")].map((choice) => choice.dataset.peopleChoice)).toEqual(["leo@northwind.test"]);
  await act(async () => { document.querySelector<HTMLElement>('[data-people-choice="leo@northwind.test"]')!.click(); });
  expect(rows()).toEqual([...SALES.map((person) => person.id), "leo@northwind.test"]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]).toEqual(["Sales", { add: { id: "leo@northwind.test", name: "Leo Martins", email: "leo@northwind.test" } }]);
  expect(field().value).toBe("");
  expect(state.departmentMeta.members.Sales).toHaveLength(4);
});

it("adds a full address that matches nobody as invited, with Enter", async () => {
  await type("sam.rivera@partner.test");
  expect(document.querySelector("[data-people-choices]")?.textContent).toContain("Invite sam.rivera@partner.test");
  await press("Enter");
  expect(save.mock.calls[0]![1]).toEqual({ add: { id: "sam.rivera@partner.test", name: "Sam Rivera", email: "sam.rivera@partner.test" } });
  expect(row("sam.rivera@partner.test").querySelector("[data-person-invited-label]")?.textContent).toBe("Invited");
});

it("says what to do when a name matches nobody", async () => {
  await type("zed");
  await press("Enter");
  expect(save).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/full email/);
});

it("makes someone lead from their row's menu, keeping everyone's titles", async () => {
  await pick("grace@northwind.test", "Make lead");
  expect(save.mock.calls[0]![1]).toEqual({ change: "grace@northwind.test", lead: true });
  expect(state.departmentMeta.members.Sales).toEqual([SALES[0], { ...SALES[1], lead: true }, SALES[2]]);
  expect(row("grace@northwind.test").querySelector("[data-person-lead-label]")).not.toBeNull();
});

it("removes someone from the department", async () => {
  await pick("grace@northwind.test", "Remove from Sales");
  expect(rows()).toEqual(["priya@northwind.test", "nina.patel@northwind.test"]);
  expect(save.mock.calls[0]![1]).toEqual({ remove: "grace@northwind.test" });
});

it("shows each change at once, saves them one after another, and takes back only the one that failed", async () => {
  const waiting: Array<{ change: DepartmentPeopleChange; answer: (ok: boolean) => void }> = [];
  save.mockReset().mockImplementation((section: string, change: DepartmentPeopleChange) => new Promise((resolve, reject) => {
    waiting.push({ change, answer: (ok) => ok ? resolve({ departmentMeta: { members: { [section]: changedPeople(state.departmentMeta.members[section]!, change) } } }) : reject(new Error("offline")) });
  }));
  await pick("grace@northwind.test", "Remove from Sales");
  await pick("nina.patel@northwind.test", "Make lead");
  expect(rows()).toEqual(["priya@northwind.test", "nina.patel@northwind.test"]);
  expect(row("nina.patel@northwind.test").dataset.personLead).toBe("true");
  expect(waiting.map(({ change }) => change)).toEqual([{ remove: "grace@northwind.test" }]);
  await act(async () => waiting[0]!.answer(false));
  expect(rows()).toEqual(SALES.map((person) => person.id));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Couldn't save that change. Check your connection and try again.");
  await act(async () => waiting[1]!.answer(true));
  expect(state.departmentMeta.members.Sales).toEqual([SALES[0], SALES[1], { ...SALES[2], lead: true }]);
  expect(row("nina.patel@northwind.test").dataset.personLead).toBe("true");
});

it("puts the list back and says so when a change cannot be saved", async () => {
  save.mockReset().mockRejectedValue(new Error("offline"));
  await pick("grace@northwind.test", "Remove from Sales");
  expect(rows()).toEqual(SALES.map((person) => person.id));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Couldn't save that change. Check your connection and try again.");
  expect(dispatch).not.toHaveBeenCalled();
});

it("sets a title from the row menu with Enter, keeping everything else as saved", async () => {
  await pick("grace@northwind.test", "Set title…");
  const title = document.querySelector<HTMLInputElement>("[data-person-title-field]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, " Account exec ");
    title.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await keyOn(title, "Enter");
  expect(save.mock.calls[0]![1]).toEqual({ change: "grace@northwind.test", role: "Account exec" });
  expect(row("grace@northwind.test").querySelector("[data-person-title]")?.textContent).toBe("· Account exec");
});

it("drops a title being edited on Escape, saving nothing even as the field goes", async () => {
  await pick("priya@northwind.test", "Set title…");
  const title = document.querySelector<HTMLInputElement>("[data-person-title-field]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Head of Sales");
    title.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await keyOn(title, "Escape");
  await act(async () => { title.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); title.dispatchEvent(new FocusEvent("blur")); });
  expect(document.querySelector("[data-person-title-field]")).toBeNull();
  expect(save).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("closes an open row menu on Escape before the dialog, and the open suggestions before that too", async () => {
  const trigger = row("grace@northwind.test").querySelector<HTMLButtonElement>("button")!;
  await act(async () => { trigger.click(); });
  expect(menu()).not.toBeNull();
  await keyOn(trigger, "Escape");
  expect(menu()).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  await type("le");
  await press("Escape");
  expect(field().value).toBe("");
  expect(onClose).not.toHaveBeenCalled();
  await press("Escape");
  expect(onClose).toHaveBeenCalledTimes(1);
});
