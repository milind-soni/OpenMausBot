// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { FinderCanvas } from "./FinderCanvas";
import { FinderQuickPrompt } from "./FinderQuickPrompt";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SKILL: WorkspaceSkillItem = {
  id: "ws:changelog",
  name: "changelog",
  description: "Writes release notes",
  origin: "workspace",
  source: "local",
  sourceKind: "local",
  enabled: true,
  scope: { allBots: true, departments: [], bots: [] },
  botOff: [],
  editable: true,
  readOnly: false,
  warnings: [],
  files: ["SKILL.md"],
  importedAt: "2026-12-11T00:00:00.000Z",
};

let host: HTMLDivElement;
let root: Root;

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function keyDown(target: HTMLElement, key: string, opts: { isComposing?: boolean; keyCode?: number } = {}): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key,
    isComposing: opts.isComposing ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.keyCode !== undefined) Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  target.dispatchEvent(ev);
  return ev;
}

describe("Skills Finder IME composition guards", () => {
  beforeEach(() => {
    setLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("ignores IME Enter in FinderQuickPrompt paste-link textarea and submits on plain Enter", () => {
    const onSubmit = vi.fn();
    act(() => {
      root.render(createElement(FinderQuickPrompt, {
        prompt: { kind: "paste-link" },
        busy: false,
        error: "",
        onClose: vi.fn(),
        onSubmit,
      }));
    });
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => setFieldValue(textarea, "https://example.com/skill"));

    act(() => { keyDown(textarea, "Enter", { isComposing: true }); });
    act(() => { keyDown(textarea, "Enter", { keyCode: 229 }); });
    expect(onSubmit).not.toHaveBeenCalled();

    act(() => { keyDown(textarea, "Enter"); });
    expect(onSubmit).toHaveBeenCalledWith("https://example.com/skill");
  });

  it("prevents default Enter form submission during IME composition in FinderQuickPrompt input", () => {
    const onSubmit = vi.fn();
    act(() => {
      root.render(createElement(FinderQuickPrompt, {
        prompt: { kind: "new-skill" },
        busy: false,
        error: "",
        onClose: vi.fn(),
        onSubmit,
      }));
    });
    const input = host.querySelector<HTMLInputElement>("form input")!;
    act(() => setFieldValue(input, "my-skill"));

    let composingEv!: KeyboardEvent;
    let webkitEv!: KeyboardEvent;
    act(() => { composingEv = keyDown(input, "Enter", { isComposing: true }); });
    act(() => { webkitEv = keyDown(input, "Enter", { keyCode: 229 }); });
    expect(composingEv.defaultPrevented).toBe(true);
    expect(webkitEv.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("ignores IME Enter/Escape in FinderCanvas inline rename and commits or cancels on non-composing keys", () => {
    const onCommitRename = vi.fn();
    const onCancelRename = vi.fn();
    const onOpenSkill = vi.fn();
    const renderCanvas = () => {
      act(() => {
        root.render(createElement(FinderCanvas, {
          location: { kind: "all-bots" },
          viewMode: "icons",
          sortKey: "name",
          sortDir: "asc",
          folders: [],
          skills: [SKILL],
          skillFiles: [],
          activeSkill: null,
          selectedIds: new Set(["ws:changelog"]),
          selectedFile: null,
          cutIds: new Set<string>(),
          renamingId: "ws:changelog",
          bots: [],
          scopeLabel: () => "All bots",
          isEnabledHere: () => true,
          onSort: vi.fn(),
          onSelect: vi.fn(),
          onSelectFile: vi.fn(),
          onSelectSkillFile: vi.fn(),
          onClearSelection: vi.fn(),
          onOpenFolder: vi.fn(),
          onOpenSkill,
          onToggleSkill: vi.fn(),
          onCommitRename,
          onCancelRename,
          onContextMenuSkill: vi.fn(),
          onContextMenuFolder: vi.fn(),
          onContextMenuEmpty: vi.fn(),
          onDropOnFolder: vi.fn(),
          onDropOnCanvas: vi.fn(),
        }));
      });
    };

    renderCanvas();
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${t("skillsFinder.renameInput")}"]`)!;
    act(() => setFieldValue(input, "renamed-skill"));

    act(() => { keyDown(input, "Enter", { isComposing: true }); });
    act(() => { keyDown(input, "Enter", { keyCode: 229 }); });
    act(() => { keyDown(input, "Escape", { isComposing: true }); });
    act(() => { keyDown(input, "Escape", { keyCode: 229 }); });
    expect(onCommitRename).not.toHaveBeenCalled();
    expect(onCancelRename).not.toHaveBeenCalled();
    expect(onOpenSkill).not.toHaveBeenCalled();

    act(() => { keyDown(input, "Enter"); });
    expect(onCommitRename).toHaveBeenCalledWith(SKILL, "renamed-skill");

    act(() => { keyDown(input, "Escape"); });
    expect(onCancelRename).toHaveBeenCalledTimes(1);
  });
});
