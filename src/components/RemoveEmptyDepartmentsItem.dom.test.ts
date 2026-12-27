// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type Action, type AppState, type Bot, type Group } from "@/state/store";
import { emptyDepartmentNames, emptyDepartmentNotice, RemoveEmptyDepartmentsItem } from "./RemoveEmptyDepartmentsItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "", notifications: true,
  color: "blue", unread: false, modelSelection: { instanceId: "claude", model: "sonnet" }, messages: [], ...extra,
});

const group = (id: string, extra: Partial<Group> = {}): Group => ({
  id, threadId: `${id}-thread`, name: id, memberIds: [], messages: [],
  defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, ...extra,
});

describe("emptyDepartmentNames", () => {
  it("excludes departments with active bots, archived bots, rooms, people, or placed other-place bots", () => {
    const empty = emptyDepartmentNames({
      sections: ["ActiveDept", "ArchivedDept", "RoomDept", "PeopleDept", "PlacedDept", "EmptyOne", "EmptyTwo"],
      bots: [
        bot("a", { section: "ActiveDept" }),
        bot("b", { section: "ArchivedDept", hidden: true }),
      ],
      groups: [group("g1", { section: "RoomDept" })],
      members: {
        PeopleDept: [{ id: "p1", name: "Ada", email: "ada@acme.test" }],
        EmptyOne: [],
      },
      extraBotsBySection: new Map([["PlacedDept", 1], ["EmptyTwo", 0]]),
    });
    expect(empty).toEqual(["EmptyOne", "EmptyTwo"]);
  });
});

describe("emptyDepartmentNotice", () => {
  it("formats singular, plural, zero, and skipped notices", () => {
    expect(emptyDepartmentNotice({ removed: ["Old"], skipped: [] })).toBe("Removed 1 empty department.");
    expect(emptyDepartmentNotice({ removed: ["OldA", "OldB"], skipped: [] })).toBe("Removed 2 empty departments.");
    expect(emptyDepartmentNotice({ removed: ["OldA"], skipped: [{ section: "BoxDept", reason: "has-computer" }] }))
      .toBe("Removed 1 empty department. Kept 1 in use.");
    expect(emptyDepartmentNotice({ removed: [], skipped: [{ section: "PeopleDept", reason: "has-people" }] }))
      .toBe("No empty departments were removed. Kept 1 in use.");
  });
});

describe("RemoveEmptyDepartmentsItem", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.unstubAllGlobals();
  });

  function renderItem(state: AppState, props: {
    onClose?: () => void;
    onFeedback?: (notice: { error: boolean; text: string }) => void;
    extraBotsBySection?: ReadonlyMap<string, number>;
    dispatch?: (action: Action) => void;
  } = {}) {
    const dispatch = props.dispatch ?? vi.fn();
    const onClose = props.onClose ?? vi.fn();
    const onFeedback = props.onFeedback ?? vi.fn();
    return {
      dispatch,
      onClose,
      onFeedback,
      mount: async () => {
        await act(async () => {
          root.render(
            createElement(BotEditorStore, {
              value: {
                state,
                dispatch,
                flushBotPatches: async () => null,
                refreshInstances: async () => {},
                refreshModels: async () => {},
              },
              children: createElement(RemoveEmptyDepartmentsItem, {
                itemClass: "menu-item",
                onClose,
                onFeedback,
                extraBotsBySection: props.extraBotsBySection,
              }),
            }),
          );
        });
      },
    };
  }

  it("renders nothing when every department has bots, rooms, or people", async () => {
    const state: AppState = {
      ...initialState,
      sections: ["Delivery", "PeopleOnly"],
      bots: [bot("a", { section: "Delivery" })],
      departmentMeta: {
        ...initialState.departmentMeta,
        members: { PeopleOnly: [{ id: "p1", name: "Ada", email: "ada@acme.test" }] },
      },
    };
    const { mount } = renderItem(state);
    await mount();
    expect(host.querySelector("[data-plus-remove-empty-departments]")).toBeNull();
  });

  it("sends the explicit empty section list, skips people departments, updates state, and reports feedback", async () => {
    const requests: Array<{ path: string; method: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      requests.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(
        JSON.stringify({
          removed: ["EmptyOne"],
          skipped: [{ section: "ComputerOnly", reason: "has-computer" }],
          sections: ["PeopleOnly", "ComputerOnly"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const state: AppState = {
      ...initialState,
      sections: ["PeopleOnly", "EmptyOne", "ComputerOnly"],
      bots: [],
      groups: [],
      departmentMeta: {
        ...initialState.departmentMeta,
        members: { PeopleOnly: [{ id: "p1", name: "Ada", email: "ada@acme.test" }] },
      },
    };
    const { mount, dispatch, onClose, onFeedback } = renderItem(state);
    await mount();

    const button = host.querySelector<HTMLButtonElement>("[data-plus-remove-empty-departments]")!;
    expect(button).not.toBeNull();
    expect(button.textContent).toContain("Remove empty departments");
    expect(button.textContent).toContain("2");

    await act(async () => { button.click(); });
    await vi.waitFor(() => expect(onFeedback).toHaveBeenCalled());

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([{
      path: "/api/sidebar-sections/empty",
      method: "DELETE",
      body: { sections: ["EmptyOne", "ComputerOnly"] },
    }]);
    expect(dispatch).toHaveBeenCalledWith({ type: "sections", sections: ["PeopleOnly", "ComputerOnly"] });
    expect(onFeedback).toHaveBeenCalledWith({ error: false, text: "Removed 1 empty department. Kept 1 in use." });
  });

  it("surfaces server errors in feedback without mutating sections", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "Admin access required" }), { status: 403, headers: { "content-type": "application/json" } }));
    const state: AppState = { ...initialState, sections: ["EmptyOne"], bots: [], groups: [] };
    const { mount, dispatch, onFeedback } = renderItem(state);
    await mount();

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-plus-remove-empty-departments]")!.click();
    });
    await vi.waitFor(() => expect(onFeedback).toHaveBeenCalled());
    expect(dispatch).not.toHaveBeenCalled();
    expect(onFeedback).toHaveBeenCalledWith({ error: true, text: "Admin access required" });
  });
});
