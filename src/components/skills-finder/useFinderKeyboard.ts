import { useEffect, type RefObject } from "react";

import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import type { FinderBaseLocation, FinderLocation } from "./finder-model";

function ownsItsKeys(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.isContentEditable || target.matches("input, textarea, select") || target.closest("[data-finder-inspector]") !== null);
}

export function useFinderKeyboard(params: {
  dialog: RefObject<HTMLElement | null>;
  disabled: boolean;
  location: FinderLocation;
  searchRef: RefObject<HTMLInputElement | null>;
  selectedIds: ReadonlySet<string>;
  visibleSkills: readonly WorkspaceSkillItem[];
  allSkills: readonly WorkspaceSkillItem[];
  activeSkill: WorkspaceSkillItem | null;
  hasUndo: boolean;
  onNewSkill: () => void;
  onUp: () => void;
  onBack: () => void;
  onForward: () => void;
  onSelectIds: (ids: Set<string>) => void;
  onCopy: (ids: string[], from: FinderBaseLocation) => void;
  onCut: (ids: string[], from: FinderBaseLocation) => void;
  onPaste: () => void;
  onDuplicate: (skill: WorkspaceSkillItem) => void;
  onUndo: () => void;
  onToggleInspector: () => void;
  onRemove: (skills: WorkspaceSkillItem[]) => void;
}) {
  const {
    dialog, disabled, location, searchRef, selectedIds, visibleSkills, allSkills, activeSkill, hasUndo,
    onNewSkill, onUp, onBack, onForward, onSelectIds, onCopy, onCut, onPaste, onDuplicate,
    onUndo, onToggleInspector, onRemove,
  } = params;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (disabled || e.defaultPrevented || e.isComposing || ownsItsKeys(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      if (mod && key === "f") { e.preventDefault(); searchRef.current?.focus(); return; }
      if (mod && key === "n") { e.preventDefault(); onNewSkill(); return; }
      if (mod && e.key === "ArrowUp") { e.preventDefault(); onUp(); return; }
      if (mod && e.key === "[") { e.preventDefault(); onBack(); return; }
      if (mod && e.key === "]") { e.preventDefault(); onForward(); return; }
      if (mod && key === "a" && visibleSkills.length > 0) {
        e.preventDefault();
        onSelectIds(new Set(visibleSkills.map((s) => s.id)));
        return;
      }
      if (mod && key === "c" && selectedIds.size > 0) {
        e.preventDefault();
        const ids = [...selectedIds].filter((id) => allSkills.some((s) => s.id === id));
        if (ids.length) onCopy(ids, location.kind === "skill" ? location.parent : location);
        return;
      }
      if (mod && key === "x" && selectedIds.size > 0) {
        e.preventDefault();
        const ids = [...selectedIds].filter((id) => {
          const item = allSkills.find((s) => s.id === id);
          return item && !item.readOnly;
        });
        if (ids.length) onCut(ids, location.kind === "skill" ? location.parent : location);
        return;
      }
      if (mod && key === "v") { e.preventDefault(); onPaste(); return; }
      if (mod && key === "d" && activeSkill) { e.preventDefault(); onDuplicate(activeSkill); return; }
      if (mod && key === "z" && hasUndo) { e.preventDefault(); onUndo(); return; }
      if (e.key === " " && activeSkill) { e.preventDefault(); onToggleInspector(); return; }
      if ((e.key === "Backspace" || e.key === "Delete") && selectedIds.size > 0) {
        e.preventDefault();
        const targets = allSkills.filter((s) => selectedIds.has(s.id));
        if (targets.length) onRemove(targets);
        return;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && visibleSkills.length > 0) {
        e.preventDefault();
        const ids = visibleSkills.map((s) => s.id);
        const cur = selectedIds.size ? ids.indexOf([...selectedIds].at(-1)!) : -1;
        const nextIdx = e.key === "ArrowDown"
          ? Math.min(ids.length - 1, cur + 1)
          : Math.max(0, cur <= 0 ? 0 : cur - 1);
        onSelectIds(new Set([ids[nextIdx]!]));
      }
    };
    const root = dialog.current;
    root?.addEventListener("keydown", onKey);
    return () => root?.removeEventListener("keydown", onKey);
  }, [
    dialog, disabled, location, searchRef, selectedIds, visibleSkills, allSkills, activeSkill, hasUndo,
    onNewSkill, onUp, onBack, onForward, onSelectIds, onCopy, onCut, onPaste, onDuplicate,
    onUndo, onToggleInspector, onRemove,
  ]);
}
