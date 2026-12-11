// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DepartmentCoordination } from "../../shared/departments";
import { setLocale } from "@/lib/i18n";

type Meta = { members: Record<string, never[]>; coordination: DepartmentCoordination; ruleFloor?: "chiefs" | "closed" };
let state: { departmentMeta: Meta; sections: string[]; bots: Array<{ id: string; section?: string }> };
const listeners = new Set<() => void>();
const dispatch = vi.fn((action: { type: string; departmentMeta?: Meta }) => {
  if (action.departmentMeta) state = { ...state, departmentMeta: action.departmentMeta };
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
let admin = true;
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => admin }));
const save = vi.fn();
vi.mock("@/lib/department-api", () => ({
  saveDepartmentCoordination: (...args: unknown[]) => save(...args),
  createCrossDepartmentRoom: vi.fn(), ensureDefaultGroup: vi.fn(),
}));
const { InterDepartmentDialog } = await import("./InterDepartmentDialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const radio = (reach: string) => document.querySelector<HTMLButtonElement>(`[data-department-reach=${reach}]`)!;
const bridge = () => document.querySelector<HTMLInputElement>("input[type=checkbox]");

async function open(coordination: DepartmentCoordination, ruleFloor?: "chiefs" | "closed") {
  state = { departmentMeta: { members: {}, coordination, ...(ruleFloor ? { ruleFloor } : {}) }, sections: ["Engineering", "Research", "Sales"], bots: [] };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(InterDepartmentDialog, { onClose: vi.fn() })); });
}

beforeEach(() => {
  setLocale("en");
  admin = true;
  save.mockReset().mockImplementation(async (coordination: DepartmentCoordination) => ({ coordination, departmentMeta: { members: {}, coordination } }));
  dispatch.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

it("shows one choice, Only through Chiefs picked, and saves another at once with nothing else changed", async () => {
  await open({ reach: "chiefs", enabled: false, mode: "all" });
  expect([...document.querySelectorAll("[role=radio]")].map((one) => one.textContent)).toEqual([
    "All botsAny bot can hand work to a bot in another department.",
    "Only through ChiefsBots work inside their own department, and each department's Chief hands work to the others.",
    "Not at allEach department works on its own. A Chief in charge of several departments still reaches each of them.",
    "Chief coordinatesEvery bot hands work only to a Chief and reports only to a Chief, in its own department too. The Chief is told to assign work and check it, not do it. That last part is an instruction, not a lock.",
  ]);
  expect(radio("chiefs").getAttribute("aria-checked")).toBe("true");
  expect(document.querySelector("[role=switch]")).toBeNull();
  expect([...document.querySelectorAll("button")].some((button) => button.textContent === "Save")).toBe(false);
  await act(async () => radio("closed").click());
  expect(save).toHaveBeenCalledWith({ reach: "closed", enabled: false, mode: "all" });
  expect(radio("closed").getAttribute("aria-checked")).toBe("true");
  expect(bridge()!.disabled).toBe(true);
  expect(bridge()!.checked).toBe(false);
});

it("reads a team that never chose as All bots, and keeps the different-people bridge and its pairs as they were", async () => {
  await open({ enabled: true, mode: "chiefs", links: [["Engineering", "Research"]] });
  expect(radio("open").getAttribute("aria-checked")).toBe("true");
  expect(bridge()!.checked).toBe(true);
  expect(document.body.textContent).toContain("Only selected department pairs");
  await act(async () => radio("chiefs").click());
  expect(save).toHaveBeenLastCalledWith({ reach: "chiefs", enabled: true, mode: "chiefs", links: [["Engineering", "Research"]] });
  await act(async () => bridge()!.click());
  expect(save).toHaveBeenLastCalledWith({ reach: "chiefs", enabled: false, mode: "chiefs", links: [["Engineering", "Research"]] });
});

it("lets someone who isn't an admin read the choice but not change it", async () => {
  admin = false;
  await open({ reach: "chiefs", enabled: false, mode: "all" });
  expect(radio("open").disabled).toBe(true);
  await act(async () => radio("open").click());
  expect(save).not.toHaveBeenCalled();
});

it("shows the stricter rule the admin portal asks for, says so, and offers only stricter choices", async () => {
  await open({ reach: "open", enabled: false, mode: "all" }, "chiefs");
  expect(radio("chiefs").getAttribute("aria-checked")).toBe("true");
  expect([radio("open").disabled, radio("chiefs").disabled, radio("closed").disabled]).toEqual([true, false, false]);
  expect(document.querySelector("[data-department-floor]")?.textContent).toBe("Your admin portal turns off choices looser than Only through Chiefs.");
  await act(async () => radio("closed").click());
  expect(save).toHaveBeenCalledWith({ reach: "closed", enabled: false, mode: "all" });
});

it("turns the Chief coordinating on over Only through Chiefs, says who it leaves alone, and off again with another choice", async () => {
  await open({ reach: "open", enabled: false, mode: "all" }, "closed");
  expect(radio("coordinator").disabled, "stricter than any floor").toBe(false);
  await act(async () => radio("coordinator").click());
  expect(save).toHaveBeenLastCalledWith({ reach: "chiefs", coordinator: true, enabled: false, mode: "all" });
  expect([radio("coordinator").getAttribute("aria-checked"), radio("closed").getAttribute("aria-checked")]).toEqual(["true", "false"]);
  expect(document.body.textContent).toContain("you can still message any bot yourself");
  await act(async () => radio("closed").click());
  expect(save).toHaveBeenLastCalledWith({ reach: "closed", coordinator: false, enabled: false, mode: "all" });
});
