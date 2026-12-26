// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { useFinderKeyboard } from "./useFinderKeyboard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SKILL = { id: "ws:a", name: "a", readOnly: false, editable: true } as unknown as WorkspaceSkillItem;

const calls = {
  onToggleInspector: vi.fn(), onRemove: vi.fn(), onUndo: vi.fn(), onSelectIds: vi.fn(), onDuplicate: vi.fn(),
};

function Harness() {
  const dialog = createRef<HTMLDivElement>();
  useFinderKeyboard({
    dialog,
    disabled: false,
    location: { kind: "all-bots" } as never,
    searchRef: createRef<HTMLInputElement>(),
    selectedIds: new Set([SKILL.id]),
    visibleSkills: [SKILL],
    allSkills: [SKILL],
    activeSkill: SKILL,
    hasUndo: true,
    onNewSkill: vi.fn(), onUp: vi.fn(), onBack: vi.fn(), onForward: vi.fn(), onCopy: vi.fn(), onCut: vi.fn(), onPaste: vi.fn(),
    ...calls,
  });
  return createElement("div", { ref: dialog },
    createElement("button", { id: "in-list" }, "row"),
    createElement("div", { "data-finder-inspector": "" }, createElement("button", { id: "in-inspector" }, "bold")),
  );
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.values(calls).forEach((fn) => fn.mockClear());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(Harness)));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const press = (id: string, key: string, mods: KeyboardEventInit = {}) =>
  act(() => { host.querySelector(`#${id}`)!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods })); });

describe("the Finder's keyboard shortcuts", () => {
  it("act on the list", () => {
    press("in-list", " ");
    press("in-list", "Delete");
    press("in-list", "z", { ctrlKey: true });
    expect(calls.onToggleInspector).toHaveBeenCalledTimes(1);
    expect(calls.onRemove).toHaveBeenCalledTimes(1);
    expect(calls.onUndo).toHaveBeenCalledTimes(1);
  });

  it("leave a button in the inspector alone, so Space presses it and Delete does not remove the skill", () => {
    press("in-inspector", " ");
    press("in-inspector", "Delete");
    press("in-inspector", "Backspace");
    press("in-inspector", "ArrowDown");
    press("in-inspector", "z", { ctrlKey: true });
    press("in-inspector", "a", { ctrlKey: true });
    expect(Object.values(calls).every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });
});
