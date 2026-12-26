import { ClipboardPaste, Copy, CopyPlus, FilePlus2, FolderOpen, FolderPlus, Link2, Pencil, Scissors, Trash2, Upload } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { MENU_ROW, MENU_SEPARATOR, MENU_SHEET } from "../menu-recipe";
import type { FinderFolderEntry } from "./finder-model";

export type FinderMenuState =
  | { kind: "empty"; x: number; y: number }
  | { kind: "skill"; skill: WorkspaceSkillItem; x: number; y: number }
  | { kind: "folder"; folder: FinderFolderEntry; x: number; y: number };

export function FinderContextMenu({
  menu,
  canPaste,
  canLinkLocal,
  canReveal,
  onClose,
  onNewSkill,
  onPasteLink,
  onImportFolder,
  onImportFiles,
  onLinkFolder,
  onOpenSkill,
  onCopySkill,
  onCutSkill,
  onPasteHere,
  onDuplicateSkill,
  onRenameSkill,
  onRevealSkill,
  onRemoveSkill,
  onOpenFolder,
}: {
  menu: FinderMenuState;
  canPaste: boolean;
  canLinkLocal: boolean;
  canReveal: boolean;
  onClose: () => void;
  onNewSkill: () => void;
  onPasteLink: () => void;
  onImportFolder?: () => void;
  onImportFiles: () => void;
  onLinkFolder: () => void;
  onOpenSkill: (skill: WorkspaceSkillItem) => void;
  onCopySkill: (skill: WorkspaceSkillItem) => void;
  onCutSkill: (skill: WorkspaceSkillItem) => void;
  onPasteHere: (targetFolder?: FinderFolderEntry) => void;
  onDuplicateSkill: (skill: WorkspaceSkillItem) => void;
  onRenameSkill: (skill: WorkspaceSkillItem) => void;
  onRevealSkill: (skill: WorkspaceSkillItem) => void;
  onRemoveSkill: (skill: WorkspaceSkillItem) => void;
  onOpenFolder: (folder: FinderFolderEntry) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const trigger = document.activeElement;
    const panel = ref.current;
    const frame = panel?.offsetParent?.getBoundingClientRect();
    if (panel && frame) {
      panel.style.left = Math.max(8, Math.min(menu.x - frame.left, frame.width - panel.offsetWidth - 8)) + "px";
      panel.style.top = Math.max(8, Math.min(menu.y - frame.top, frame.height - panel.offsetHeight - 8)) + "px";
    }
    panel?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, [menu]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const row = (label: string, icon: React.ReactNode, action: () => void, options: { shortcut?: string; danger?: boolean; disabled?: boolean } = {}) => (
    <button
      type="button"
      role="menuitem"
      disabled={options.disabled}
      onClick={() => { onClose(); action(); }}
      className={cn(
        MENU_ROW,
        "w-full text-start disabled:opacity-40",
        options.danger ? "text-danger hover:bg-danger/10" : "text-ink",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-ink-secondary">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {options.shortcut && <span className="text-[11px] text-ink-tertiary">{options.shortcut}</span>}
    </button>
  );

  return (
    <div
      ref={ref}
      role="menu"
      data-finder-context-menu
      onKeyDown={(event) => {
        if (event.key === "Tab") return onClose();
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        const index = items.findIndex((item) => item === document.activeElement);
        const step = event.key === "ArrowDown" ? 1 : -1;
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + step + items.length) % items.length;
        items[next]?.focus();
      }}
      className={cn(MENU_SHEET, "absolute z-[110] max-h-[calc(100%-16px)] min-w-[220px] overflow-y-auto p-1")}
    >
      {menu.kind === "empty" && (
        <>
          {row(t("skillsFinder.action.newSkill"), <FilePlus2 size={14} aria-hidden="true" />, onNewSkill, { shortcut: "⌘N" })}
          {canPaste && row(t("skillsFinder.action.paste"), <ClipboardPaste size={14} aria-hidden="true" />, () => onPasteHere(), { shortcut: "⌘V" })}
          <div className={MENU_SEPARATOR} />
          {row(t("skillsFinder.action.pasteLink"), <Link2 size={14} aria-hidden="true" />, onPasteLink)}
          {onImportFolder && row(t("skillsFinder.action.importFolder"), <FolderOpen size={14} aria-hidden="true" />, onImportFolder)}
          {row(t("skillsFinder.action.importFiles"), <Upload size={14} aria-hidden="true" />, onImportFiles)}
          {canLinkLocal && row(t("skillsFinder.linkFolder"), <FolderPlus size={14} aria-hidden="true" />, onLinkFolder)}
        </>
      )}

      {menu.kind === "folder" && (
        <>
          {row(t("skillsFinder.action.open"), <FolderOpen size={14} aria-hidden="true" />, () => onOpenFolder(menu.folder))}
          {canPaste && row(t("skillsFinder.action.pasteHere"), <ClipboardPaste size={14} aria-hidden="true" />, () => onPasteHere(menu.folder), { shortcut: "⌘V" })}
          <div className={MENU_SEPARATOR} />
          {row(t("skillsFinder.action.newSkill"), <FilePlus2 size={14} aria-hidden="true" />, onNewSkill, { shortcut: "⌘N" })}
        </>
      )}

      {menu.kind === "skill" && (
        <>
          {row(t("skillsFinder.action.open"), <FolderOpen size={14} aria-hidden="true" />, () => onOpenSkill(menu.skill))}
          <div className={MENU_SEPARATOR} />
          {row(t("skillsFinder.action.copy"), <Copy size={14} aria-hidden="true" />, () => onCopySkill(menu.skill), { shortcut: "⌘C" })}
          {!menu.skill.readOnly && row(t("skillsFinder.action.cut"), <Scissors size={14} aria-hidden="true" />, () => onCutSkill(menu.skill), { shortcut: "⌘X" })}
          {row(t("skillsFinder.duplicate"), <CopyPlus size={14} aria-hidden="true" />, () => onDuplicateSkill(menu.skill), { shortcut: "⌘D" })}
          {menu.skill.editable && row(t("skills.library.rename"), <Pencil size={14} aria-hidden="true" />, () => onRenameSkill(menu.skill))}
          {canReveal && menu.skill.diskPath && (
            <>
              <div className={MENU_SEPARATOR} />
              {row(t("skillsFinder.reveal"), <FolderOpen size={14} aria-hidden="true" />, () => onRevealSkill(menu.skill))}
            </>
          )}
          {!menu.skill.readOnly && (
            <>
              <div className={MENU_SEPARATOR} />
              {row(t("skills.remove"), <Trash2 size={14} aria-hidden="true" />, () => onRemoveSkill(menu.skill), { shortcut: "⌫", danger: true })}
            </>
          )}
        </>
      )}
    </div>
  );
}
