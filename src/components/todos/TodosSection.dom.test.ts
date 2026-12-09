// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BacklogTask } from "../../../shared/backlog";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  tasks: [] as BacklogTask[],
  patchFail: false,
  apiCalls: [] as Array<{ path: string; method?: string; body?: string }>,
  openExternal: vi.fn(async () => true),
  revealInFolder: vi.fn(async () => "shown" as const),
}));

vi.mock("@/state/store", () => ({
  api: async (path: string, init?: RequestInit) => {
    fixture.apiCalls.push({ path, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
    if (path === "/api/backlog/tasks") {
      return { tasks: fixture.tasks, tasksDir: "C:\\Projects\\backlog\\tasks", exists: true };
    }
    if (path.startsWith("/api/backlog/tasks/") && init?.method === "PATCH") {
      if (fixture.patchFail) throw new Error("boom");
      const id = decodeURIComponent(path.split("/").pop()!);
      const { status } = JSON.parse(String(init.body)) as { status: BacklogTask["status"] };
      fixture.tasks = fixture.tasks.map((task) => (task.id === id ? { ...task, status } : task));
      return { task: fixture.tasks.find((task) => task.id === id) };
    }
    return {};
  },
}));

const { TodosSection } = await import("./TodosSection");

let root: Root | null = null;
const settle = async () => {
  for (let i = 0; i < 15; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const renderTodos = async () => {
  if (!root) {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  flushSync(() => root!.render(createElement(TodosSection)));
  await settle();
};

const cards = () => [...document.querySelectorAll<HTMLElement>("[data-todo-card]")];

beforeEach(() => {
  fixture.apiCalls = [];
  fixture.patchFail = false;
  fixture.openExternal.mockClear();
  fixture.revealInFolder.mockClear();
  fixture.tasks = [
    {
      id: "TASK-1",
      title: "First To Do",
      status: "To Do",
      priority: "high",
      labels: ["LIMBEN"],
      references: ["https://github.com/OrchestratorInc/agent-orchestrator"],
      createdDate: "2026-12-09T12:57:21Z",
      ordinal: 1000,
      description: "First description",
      fileName: "task-1.md",
    },
    {
      id: "TASK-2",
      title: "Needs Decision",
      status: "Needs you",
      priority: "medium",
      labels: [],
      references: ["C:\\Users\\frank\\Documents\\frank\\Projects\\OpenMausBot\\server\\backlog.ts"],
      createdDate: null,
      ordinal: 2000,
      description: null,
      fileName: "task-2.md",
    },
    {
      id: "TASK-3",
      title: "Active Work",
      status: "In Progress",
      priority: "low",
      labels: [],
      references: [],
      createdDate: null,
      ordinal: 3000,
      description: null,
      fileName: "task-3.md",
    },
    {
      id: "TASK-4",
      title: "Finished Work",
      status: "Done",
      priority: null,
      labels: [],
      references: [],
      createdDate: null,
      ordinal: 4000,
      description: null,
      fileName: "task-4.md",
    },
  ];
  Object.assign(window, {
    ogb: {
      openExternal: fixture.openExternal,
      revealInFolder: fixture.revealInFolder,
    },
  });
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  setLocale("en");
  delete (window as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

describe("TodosSection", () => {
  it("pins Needs you tasks first, supports 4-state filtering, status switching, and reference links", async () => {
    setLocale("zh");
    await renderTodos();

    expect(cards().map((card) => card.dataset.todoCard)).toEqual(["TASK-2", "TASK-3", "TASK-1", "TASK-4"]);
    expect(document.querySelector('[data-todo-filter="Needs you"]')?.textContent).toContain("待你拍板");

    // Filter to Needs you
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-todo-filter="Needs you"]')?.click());
    await settle();
    expect(cards().map((card) => card.dataset.todoCard)).toEqual(["TASK-2"]);

    // Back to All and switch TASK-1 to Needs you
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-todo-filter="all"]')?.click());
    await settle();
    const task1 = document.querySelector('[data-todo-card="TASK-1"]')!;
    flushSync(() => task1.querySelector<HTMLButtonElement>('[data-todo-set-status="Needs you"]')?.click());
    await settle();

    expect(fixture.apiCalls.some((call) => call.path === "/api/backlog/tasks/TASK-1" && call.method === "PATCH")).toBe(true);
    expect(document.querySelector('[data-todo-card="TASK-1"] [data-todo-status]')?.getAttribute("data-todo-status")).toBe("Needs you");

    // Click HTTP reference & local path reference
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-todo-ref="https://github.com/OrchestratorInc/agent-orchestrator"]')?.click());
    await settle();
    expect(fixture.openExternal).toHaveBeenCalledWith("https://github.com/OrchestratorInc/agent-orchestrator");

    flushSync(() => document.querySelector<HTMLButtonElement>('[data-todo-ref*="backlog.ts"]')?.click());
    await settle();
    expect(fixture.revealInFolder).toHaveBeenCalledWith("C:\\Users\\frank\\Documents\\frank\\Projects\\OpenMausBot\\server\\backlog.ts");
  });

  it("rolls back optimistic status update and shows an error when PATCH fails", async () => {
    await renderTodos();
    fixture.patchFail = true;

    const task1 = document.querySelector('[data-todo-card="TASK-1"]')!;
    flushSync(() => task1.querySelector<HTMLButtonElement>('[data-todo-set-status="Done"]')?.click());
    await settle();

    expect(document.querySelector('[data-todo-card="TASK-1"] [data-todo-status]')?.getAttribute("data-todo-status")).toBe("To Do");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Could not update status.");
  });
});
