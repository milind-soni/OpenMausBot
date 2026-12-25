// @vitest-environment happy-dom
import { StrictMode, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, Bot, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({
  state: {} as AppState,
  dispatch: vi.fn(),
  api: vi.fn(),
  admin: true as boolean | null,
}));

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock("@/state/api", async (original) => ({
  ...await original<typeof import("@/state/api")>(),
  api: fixture.api,
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));

const { initialState } = await import("@/state/store");
const { ManageDepartmentsDialog } = await import("./ManageDepartmentsDialog");

const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "", notifications: true,
  color: "green", unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [], ...extra,
});
const room = (id: string, section?: string): Group => ({
  id, threadId: `${id}-thread`, name: id, memberIds: [], messages: [],
  defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1,
  ...(section ? { section } : {}),
});

let root: Root;
let host: HTMLElement;
const onClose = vi.fn();
const onRenamed = vi.fn();
const settle = () => new Promise((done) => setTimeout(done, 30));

const render = (extraBotsBySection?: ReadonlyMap<string, number>) =>
  flushSync(() => root.render(createElement(ManageDepartmentsDialog, { onClose, onRenamed, extraBotsBySection })));

beforeEach(() => {
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  fixture.admin = true;
  onClose.mockReset();
  onRenamed.mockReset();
  fixture.state = {
    ...initialState,
    sections: ["Operations", "EmptyTwo", "ArchivedOnly", "MovedOnly", "EmptyOne", "RoomDept", "ComputerDept"],
    bots: [
      bot("ada", { section: "Operations" }),
      bot("ben", { section: "Operations" }),
      bot("old", { section: "ArchivedOnly", hidden: true }),
      bot("relocated", { section: "MovedOnly", hidden: true, movedTo: { team: { id: "t1", name: "Cloud Org" }, state: "moved", at: 1 } }),
    ],
    groups: [room("sync", "RoomDept")],
  };
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/team-computers") return { computers: [{ id: "c1", section: "ComputerDept" }] };
    return { sections: fixture.state.sections };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("ManageDepartmentsDialog", () => {
  it("shows bot, archived, moved, room, computer, One List, and empty counts accurately", async () => {
    render(new Map([["EmptyTwo", 1]]));
    await settle();
    expect(document.querySelector("[data-manage-departments-subtitle]")?.textContent).toBe("7 departments · 1 empty");

    const row = (name: string) => document.querySelector<HTMLElement>(`[data-manage-department-row="${name}"]`)!;
    expect(row("Operations").dataset.manageDepartmentEmpty).toBe("false");
    expect(row("Operations").textContent).toContain("2 bots");
    expect(row("ArchivedOnly").dataset.manageDepartmentEmpty).toBe("false");
    expect(row("ArchivedOnly").textContent).toContain("1 archived");
    expect(row("MovedOnly").dataset.manageDepartmentEmpty).toBe("false");
    expect(row("MovedOnly").textContent).toContain("1 moved");
    expect(row("RoomDept").dataset.manageDepartmentEmpty).toBe("false");
    expect(row("RoomDept").textContent).toContain("1 group chat");
    expect(row("ComputerDept").dataset.manageDepartmentEmpty).toBe("false");
    expect(row("ComputerDept").textContent).toContain("Computer assigned");
    expect(row("EmptyTwo").dataset.manageDepartmentEmpty).toBe("false");
    expect(row("EmptyTwo").textContent).toContain("1 bot");
    expect(row("EmptyOne").dataset.manageDepartmentEmpty).toBe("true");
  });

  it("does not request /api/team-computers for non-admin sessions", async () => {
    fixture.admin = false;
    render();
    await settle();
    expect(fixture.api).not.toHaveBeenCalledWith("/api/team-computers");
  });

  it("reorders departments with Move up, Move down, and Sort A-Z and surfaces reorder failures", async () => {
    fixture.state = { ...initialState, sections: ["Zeta", "Alpha", "Middle"], bots: [], groups: [] };
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team-computers") return { computers: [] };
      if (path === "/api/sidebar-sections/order") return { sections: JSON.parse(String(init?.body)).sections };
      return {};
    });
    render();
    await settle();

    expect(document.querySelector<HTMLButtonElement>('[data-manage-department-up="Zeta"]')!.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-manage-department-down="Middle"]')!.disabled).toBe(true);

    flushSync(() => document.querySelector<HTMLButtonElement>('[data-manage-department-up="Alpha"]')!.click());
    await settle();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "sectionsOrdered", sections: ["Alpha", "Zeta", "Middle"] });
    expect(fixture.api).toHaveBeenCalledWith(
      "/api/sidebar-sections/order",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ sections: ["Alpha", "Zeta", "Middle"] }) }),
    );

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-sort]")!.click());
    await settle();
    expect(document.querySelector("[data-manage-departments-status]")?.textContent).toBe("Sorted departments A-Z.");

    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/sidebar-sections/order") throw new Error("server down");
      return { sections: ["Zeta", "Alpha", "Middle"] };
    });
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-manage-department-down="Zeta"]')!.click());
    await settle();
    expect(document.querySelector("[data-manage-departments-error]")?.textContent).toBe("Could not save department order.");
  });

  it("keeps focus inside dialog on inline rename cancel/commit and carries computer assignment across rename", async () => {
    fixture.state = { ...initialState, sections: ["ComputerDept", "Beta"], bots: [], groups: [] };
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/team-computers") return { computers: [{ id: "c1", section: "ComputerDept" }] };
      if (path.startsWith("/api/sidebar-sections?section=ComputerDept")) return { sections: ["Lab", "Beta"] };
      return {};
    });
    render();
    await settle();

    const dialogEl = document.querySelector<HTMLElement>("[data-manage-departments-dialog]")!;
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-manage-department-rename="ComputerDept"]')!.click());
    const input = document.querySelector<HTMLInputElement>("[data-manage-department-rename-input]")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    flushSync(() => {
      setter.call(input, "Beta");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-department-rename-save]")!.click());
    expect(document.querySelector("[data-manage-departments-error]")?.textContent).toBe("A department with that name already exists.");

    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    expect(document.querySelector("[data-manage-department-rename-input]")).toBeNull();
    expect(dialogEl.contains(document.activeElement)).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    flushSync(() => document.querySelector<HTMLButtonElement>('[data-manage-department-rename="ComputerDept"]')!.click());
    const input2 = document.querySelector<HTMLInputElement>("[data-manage-department-rename-input]")!;
    flushSync(() => {
      setter.call(input2, "Lab");
      input2.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await settle();
    expect(onRenamed).toHaveBeenCalledWith("ComputerDept", "Lab");
    fixture.state = { ...fixture.state, sections: ["Lab", "Beta"] };
    render();
    await settle();
    expect(document.querySelector<HTMLElement>('[data-manage-department-row="Lab"]')?.dataset.manageDepartmentEmpty).toBe("false");
    expect(document.querySelector<HTMLElement>('[data-manage-department-row="Lab"]')?.textContent).toContain("Computer assigned");
    expect(dialogEl.contains(document.activeElement)).toBe(true);
  });

  it("previews empty departments, sends explicit target list, updates computer state on skip, and reports error reasons", async () => {
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team-computers") return { computers: [{ id: "c1", section: "ComputerDept" }] };
      if (path === "/api/sidebar-sections/empty" && init?.method === "DELETE") {
        return {
          removed: ["EmptyOne"],
          skipped: [
            { section: "EmptyTwo", reason: "has-computer" },
          ],
          sections: ["Operations", "EmptyTwo", "ArchivedOnly", "MovedOnly", "RoomDept", "ComputerDept"],
        };
      }
      return {};
    });
    render();
    await settle();

    const pruneButton = document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!;
    expect(pruneButton.getAttribute("aria-expanded")).toBe("false");
    flushSync(() => pruneButton.click());
    expect(pruneButton.getAttribute("aria-expanded")).toBe("true");

    const preview = document.querySelector("[data-manage-departments-prune-preview]")!;
    expect(preview.textContent).toContain("EmptyOne");
    expect(preview.textContent).toContain("EmptyTwo");

    const dialogEl = document.querySelector<HTMLElement>("[data-manage-departments-dialog]")!;
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune-cancel]")!.click());
    await settle();
    expect(document.querySelector("[data-manage-departments-prune-preview]")).toBeNull();
    expect(dialogEl.contains(document.activeElement)).toBe(true);

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.click());
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune-confirm]")!.click());
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/sidebar-sections/empty", {
      method: "DELETE",
      body: JSON.stringify({ sections: ["EmptyTwo", "EmptyOne"] }),
      timeoutMs: 10_000,
    });
    const status = document.querySelector("[data-manage-departments-status]")?.textContent ?? "";
    expect(status).toContain("Removed 1 empty department.");
    expect(status).toContain("EmptyTwo (Computer assigned)");
    expect(document.querySelector<HTMLElement>('[data-manage-department-row="EmptyTwo"]')?.dataset.manageDepartmentEmpty).toBe("false");
    expect(dialogEl.contains(document.activeElement)).toBe(true);
  });

  it("clears stale editing and confirmingTargets state when SSE updates sections externally", async () => {
    fixture.state = { ...initialState, sections: ["Alpha", "EmptyOne"], bots: [bot("ada", { section: "Alpha" })], groups: [] };
    fixture.api.mockResolvedValue({ computers: [] });
    render();
    await settle();

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.click());
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-manage-department-rename="EmptyOne"]')!.click());
    expect(document.querySelector("[data-manage-departments-prune-preview]")).not.toBeNull();
    expect(document.querySelector("[data-manage-department-rename-input]")).not.toBeNull();

    fixture.state = { ...fixture.state, sections: ["Alpha"] };
    render();
    await settle();
    expect(document.querySelector("[data-manage-departments-prune-preview]")).toBeNull();
    expect(document.querySelector("[data-manage-department-rename-input]")).toBeNull();
    const dialogEl = document.querySelector<HTMLElement>("[data-manage-departments-dialog]")!;
    flushSync(() => dialogEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("freezes previewed prune targets so newly appearing SSE empty departments are not silently deleted", async () => {
    fixture.state = { ...initialState, sections: ["Alpha", "EmptyOne"], bots: [bot("ada", { section: "Alpha" })], groups: [] };
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team-computers") return { computers: [] };
      if (path === "/api/sidebar-sections/empty" && init?.method === "DELETE") {
        const body = JSON.parse(String(init.body)) as { sections: string[] };
        return { removed: body.sections, skipped: [], sections: ["Alpha", "ArrivedLater"] };
      }
      return {};
    });
    render();
    await settle();

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.click());
    expect(document.querySelector("[data-manage-departments-prune-preview]")?.textContent).toContain("EmptyOne");

    fixture.state = { ...fixture.state, sections: ["Alpha", "EmptyOne", "ArrivedLater"] };
    render();
    await settle();
    const preview = document.querySelector("[data-manage-departments-prune-preview]")!;
    expect(preview.textContent).toContain("EmptyOne");
    expect(preview.textContent).not.toContain("ArrivedLater");

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune-confirm]")!.click());
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/sidebar-sections/empty", {
      method: "DELETE",
      body: JSON.stringify({ sections: ["EmptyOne"] }),
      timeoutMs: 10_000,
    });
  });

  it("blocks bulk prune while /api/team-computers is loading or failed and recovers on retry", async () => {
    fixture.state = { ...initialState, sections: ["ComputerDept", "EmptyOne"], bots: [], groups: [] };
    let rejectFirst!: (error: Error) => void;
    let calls = 0;
    fixture.api.mockImplementation((path: string) => {
      if (path !== "/api/team-computers") return Promise.resolve({});
      calls += 1;
      if (calls === 1) return new Promise((_, reject) => { rejectFirst = reject; });
      return Promise.resolve({ computers: [{ id: "c1", section: "ComputerDept" }] });
    });
    render();

    expect(document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.disabled).toBe(true);

    rejectFirst(new Error("network down"));
    await settle();
    expect(document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.disabled).toBe(true);
    expect(document.querySelector("[data-manage-departments-computers-error]")?.textContent).toContain("Could not check assigned computers");

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-computers-retry]")!.click());
    await settle();
    expect(document.querySelector("[data-manage-departments-computers-error]")).toBeNull();
    expect(document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.disabled).toBe(false);
    expect(document.querySelector<HTMLElement>('[data-manage-department-row="ComputerDept"]')?.dataset.manageDepartmentEmpty).toBe("false");
  });

  it("chunks bulk prune requests over 200 targets and refreshes sections on timeout or failure", async () => {
    const many = Array.from({ length: 205 }, (_, i) => `Empty${i + 1}`);
    fixture.state = { ...initialState, sections: ["Keep", ...many], bots: [bot("ada", { section: "Keep" })], groups: [] };
    const batches: number[] = [];
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team-computers") return { computers: [] };
      if (path === "/api/sidebar-sections/empty" && init?.method === "DELETE") {
        const body = JSON.parse(String(init.body)) as { sections: string[] };
        batches.push(body.sections.length);
        return { removed: body.sections, skipped: [], sections: ["Keep"] };
      }
      return {};
    });
    render();
    await settle();

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.click());
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune-confirm]")!.click());
    await settle();

    expect(batches).toEqual([200, 5]);
    expect(document.querySelector("[data-manage-departments-status]")?.textContent).toBe("Removed 205 empty departments.");

    fixture.state = { ...initialState, sections: ["Keep", "Empty1"], bots: [bot("ada", { section: "Keep" })], groups: [] };
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team-computers") return { computers: [] };
      if (path === "/api/sidebar-sections/empty" && init?.method === "DELETE") throw new Error("Timed out");
      if (path === "/api/sidebar-sections") return { sections: ["Keep"] };
      return {};
    });
    render();
    await settle();

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.click());
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune-confirm]")!.click());
    await settle();

    expect(document.querySelector("[data-manage-departments-error]")?.textContent).toBe("Timed out");
    expect(fixture.api).toHaveBeenCalledWith("/api/sidebar-sections", { timeoutMs: 10_000 });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "sections", sections: ["Keep"] });
  });

  it("completes bulk prune cleanly under React StrictMode without staying stuck busy", async () => {
    fixture.state = { ...initialState, sections: ["Alpha", "EmptyOne"], bots: [bot("ada", { section: "Alpha" })], groups: [] };
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team-computers") return { computers: [] };
      if (path === "/api/sidebar-sections/empty" && init?.method === "DELETE") {
        return { removed: ["EmptyOne"], skipped: [], sections: ["Alpha"] };
      }
      return {};
    });
    flushSync(() => root.render(createElement(StrictMode, null, createElement(ManageDepartmentsDialog, { onClose, onRenamed }))));
    await settle();

    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune]")!.click());
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-manage-departments-prune-confirm]")!.click());
    await settle();

    expect(document.querySelector("[data-manage-departments-dialog]")?.getAttribute("aria-busy")).toBe("false");
    expect(document.querySelector("[data-manage-departments-prune-preview]")).toBeNull();
    expect(document.querySelector("[data-manage-departments-status]")?.textContent).toBe("Removed 1 empty department.");
  });
});
