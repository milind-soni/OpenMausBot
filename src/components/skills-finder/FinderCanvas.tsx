import { AlertTriangle, ArrowDown, ArrowUp, ChevronRight, Cloud, FileCode2, FileText, Folder, FolderOpen, Laptop, Server, Sparkles } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type MouseEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import type { Bot } from "@/state/store";
import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { BotAvatar } from "../Avatar";
import { Switch } from "../SettingsPrimitives";
import { isCodeFile } from "./finder-tree";
import { SkillFileTree } from "./SkillFileTree";
import {
  BOT_DRAG_MIME,
  SKILL_DRAG_MIME,
  type FinderBaseLocation,
  type FinderFolderEntry,
  type FinderLocation,
  type FinderSortDir,
  type FinderSortKey,
  type FinderViewMode,
} from "./finder-model";

export interface CanvasProps {
  emptyState?: "loading" | "filtered" | "folder";
  location: FinderLocation;
  viewMode: FinderViewMode;
  sortKey: FinderSortKey;
  sortDir: FinderSortDir;
  folders: readonly FinderFolderEntry[];
  skills: readonly WorkspaceSkillItem[];
  skillFiles: readonly string[];
  activeSkill: WorkspaceSkillItem | null;
  selectedIds: ReadonlySet<string>;
  selectedFile: string | null;
  cutIds: ReadonlySet<string>;
  renamingId: string | null;
  bots: readonly Bot[];
  scopeLabel: (skill: WorkspaceSkillItem) => string;
  isEnabledHere: (skill: WorkspaceSkillItem) => boolean;
  onSort: (key: FinderSortKey) => void;
  onSelect: (id: string, multi: boolean, range: boolean) => void;
  onSelectFile: (path: string) => void;
  onSelectSkillFile: (skill: WorkspaceSkillItem, path: string) => void;
  onClearSelection: () => void;
  onOpenFolder: (loc: FinderBaseLocation) => void;
  onOpenSkill: (skill: WorkspaceSkillItem) => void;
  onToggleSkill: (skill: WorkspaceSkillItem) => void;
  onCommitRename: (skill: WorkspaceSkillItem, nextName: string) => void;
  onCancelRename: () => void;
  onContextMenuSkill: (skill: WorkspaceSkillItem, e: MouseEvent) => void;
  onContextMenuFolder: (folder: FinderFolderEntry, e: MouseEvent) => void;
  onContextMenuEmpty: (e: MouseEvent) => void;
  onDropOnFolder: (target: FinderBaseLocation, e: DragEvent) => void;
  onDropOnCanvas: (e: DragEvent) => void;
}

function InlineRenameInput({ initial, onCommit, onCancel }: { initial: string; onCommit: (val: string) => void; onCancel: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(initial);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      dir="auto"
      value={draft}
      aria-label={t("skillsFinder.renameInput")}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onChange={(e) => setDraft(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
      onBlur={() => onCommit(draft.trim())}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (imeComposing(e.nativeEvent)) return;
        if (e.key === "Enter") { e.preventDefault(); onCommit(draft.trim()); }
        if (e.key === "Escape") { e.preventDefault(); onCancel(); }
      }}
      className="w-full rounded-[4px] border border-focus bg-inset px-1.5 py-0.5 text-[13px] text-ink outline-none"
    />
  );
}

function primaryExtension(files: readonly string[]): string {
  const code = files.find((f) => isCodeFile(f));
  if (code) {
    const m = code.match(/\.([a-z0-9]+)$/i);
    if (m) return `.${m[1]!.toLowerCase()}`;
  }
  return files.length > 1 ? "dir" : ".md";
}

function FolderGlyph({ folder, size }: { folder: FinderFolderEntry; size: "sm" | "lg" }) {
  if (folder.kind === "bot" && folder.bot) {
    const bot = folder.bot as Bot;
    return size === "lg" ? (
      <div className="relative flex size-14 items-center justify-center">
        <Folder size={52} className="fill-accent/20 text-accent-text/85" aria-hidden="true" />
        <div className="absolute bottom-1 end-0.5 rounded-full bg-app p-0.5 shadow-xs">
          <BotAvatar bot={bot} size={20} />
        </div>
      </div>
    ) : (
      <BotAvatar bot={bot} size={17} />
    );
  }
  if (folder.kind === "all-bots") {
    return size === "lg" ? (
      <div className="relative flex size-14 items-center justify-center">
        <Folder size={52} className="fill-accent/25 text-accent-text" aria-hidden="true" />
        <Sparkles size={15} className="absolute mt-1.5 text-accent-text" aria-hidden="true" />
      </div>
    ) : (
      <Sparkles size={15} className="text-accent-text" aria-hidden="true" />
    );
  }
  if (folder.kind === "device") {
    const Badge = folder.deviceKind === "cloud"
      ? Cloud
      : folder.deviceKind === "local"
        ? Laptop
        : Server;
    return size === "lg" ? (
      <div className="relative flex size-14 items-center justify-center">
        <Folder size={52} className="fill-accent/20 text-accent-text/85" aria-hidden="true" />
        <Badge size={15} className="absolute mt-1.5 text-accent-text" aria-hidden="true" />
      </div>
    ) : (
      <Badge size={15} className="text-accent-text" aria-hidden="true" />
    );
  }
  return size === "lg"
    ? <Folder size={52} className="fill-accent/20 text-accent-text/85" aria-hidden="true" />
    : <Folder size={15} className="fill-accent/20 text-accent-text/85" aria-hidden="true" />;
}

function SkillGlyph({ skill, size }: { skill: WorkspaceSkillItem; size: "sm" | "lg" }) {
  const hasCode = skill.files.some((f) => isCodeFile(f));
  const hasExtras = skill.files.length > 1;
  if (size === "lg") {
    const ext = primaryExtension(skill.files);
    return (
      <div className="relative flex h-14 w-11 flex-col items-center justify-center rounded-[7px] border border-hairline bg-card shadow-xs">
        {hasCode
          ? <FileCode2 size={21} className="text-accent-text" aria-hidden="true" />
          : hasExtras
            ? <FolderOpen size={21} className="text-accent-text/85" aria-hidden="true" />
            : <FileText size={21} className="text-ink-secondary" aria-hidden="true" />}
        <span className="mt-1 rounded bg-inset px-1 text-[9px] font-medium leading-[13px] tracking-[0.01em] text-ink-secondary">
          {ext}
        </span>
        {skill.warnings.length > 0 && (
          <AlertTriangle size={13} className="absolute -end-1 -top-1 text-warning" aria-hidden="true" />
        )}
      </div>
    );
  }
  return hasCode
    ? <FileCode2 size={15} className="shrink-0 text-accent-text" aria-hidden="true" />
    : hasExtras
      ? <FolderOpen size={15} className="shrink-0 text-accent-text/85" aria-hidden="true" />
      : <FileText size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" />;
}

function FileGlyph({ path }: { path: string }) {
  return isCodeFile(path)
    ? <FileCode2 size={15} className="shrink-0 text-accent-text" aria-hidden="true" />
    : <FileText size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" />;
}

export function FinderCanvas(props: CanvasProps) {
  const {
    location, viewMode, sortKey, sortDir, folders, skills, skillFiles, activeSkill,
    selectedIds, selectedFile, cutIds, renamingId, scopeLabel, isEnabledHere,
    onSort, onSelect, onSelectFile, onSelectSkillFile, onClearSelection, onOpenFolder, onOpenSkill,
    onToggleSkill, onCommitRename, onCancelRename, onContextMenuSkill, onContextMenuFolder,
    onContextMenuEmpty, onDropOnFolder, onDropOnCanvas,
  } = props;
  const [draggingOverCanvas, setDraggingOverCanvas] = useState(false);
  const [hoverFolderId, setHoverFolderId] = useState<string | null>(null);
  const [expandedRows, setExpandedRows] = useState<Set<string>>(() => new Set());

  const toggleExpandRow = (id: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const botSpecific = location.kind === "bot"
    ? skills.filter((s) => s.origin === "bot" || (!s.scope.allBots && s.scope.bots.includes(location.botId)))
    : [];
  const botShared = location.kind === "bot"
    ? skills.filter((s) => !botSpecific.some((one) => one.id === s.id))
    : [];
  const deviceSpecific = location.kind === "device"
    ? skills.filter((s) => !s.scope.allBots && Boolean(s.scope.devices?.includes(location.deviceId)))
    : [];
  const deviceShared = location.kind === "device"
    ? skills.filter((s) => !deviceSpecific.some((one) => one.id === s.id))
    : [];
  const groupedSections: Array<{ label?: string; items: readonly WorkspaceSkillItem[] }> = location.kind === "bot" && (botSpecific.length > 0 || botShared.length > 0)
    ? [
        ...(botSpecific.length > 0 ? [{ label: t("skillsFinder.section.agentSpecific"), items: botSpecific }] : []),
        ...(botShared.length > 0 ? [{ label: t("skillsFinder.section.sharedWorkspace"), items: botShared }] : []),
      ]
    : location.kind === "device" && (deviceSpecific.length > 0 || deviceShared.length > 0)
      ? [
          ...(deviceSpecific.length > 0 ? [{ label: t("skillsFinder.section.onThisDevice"), items: deviceSpecific }] : []),
          ...(deviceShared.length > 0 ? [{ label: t("skillsFinder.section.sharedWorkspace"), items: deviceShared }] : []),
        ]
      : [{ items: skills }];

  const startDragSkill = (skill: WorkspaceSkillItem, e: DragEvent) => {
    const ids = selectedIds.has(skill.id) ? [...selectedIds] : [skill.id];
    e.dataTransfer.setData(SKILL_DRAG_MIME, JSON.stringify({ ids, from: location.kind === "skill" ? location.parent : location }));
    e.dataTransfer.effectAllowed = "copyMove";
  };

  const startDragFolder = (folder: FinderFolderEntry, e: DragEvent) => {
    if (folder.kind !== "bot" || !folder.bot) return;
    e.dataTransfer.setData(BOT_DRAG_MIME, JSON.stringify({ botId: folder.bot.id, fromSection: folder.bot.section ?? "" }));
    e.dataTransfer.effectAllowed = "move";
  };

  const handleCanvasDragOver = (e: DragEvent) => {
    if (location.kind === "computer" || location.kind === "linked") return;
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDraggingOverCanvas(true);
    }
  };

  const handleCanvasDrop = (e: DragEvent) => {
    setDraggingOverCanvas(false);
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      onDropOnCanvas(e);
    }
  };

  if (location.kind === "skill" && activeSkill) {
    return (
      <div
        data-finder-canvas="skill-files"
        className="@container relative flex min-h-0 flex-1 flex-col overflow-y-auto bg-app"
        onDragOver={handleCanvasDragOver}
        onDragLeave={() => setDraggingOverCanvas(false)}
        onDrop={handleCanvasDrop}
        onContextMenu={(e) => { if (e.target === e.currentTarget) onContextMenuEmpty(e); }}
      >
        {viewMode === "icons" ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-2 p-4">
            {skillFiles.map((file) => {
              const selected = selectedFile === file;
              return (
                <button
                  key={file}
                  type="button"
                  data-finder-file={file}
                  onClick={() => onSelectFile(file)}
                  className={cn(
                    "flex flex-col items-center gap-2 rounded-xl p-3 text-center transition-colors motion-reduce:transition-none",
                    selected ? "bg-accent/15 ring-1 ring-accent/40" : "hover:bg-ink/[0.05]",
                  )}
                >
                  <div className="flex size-12 items-center justify-center rounded-xl border border-hairline bg-card">
                    <FileGlyph path={file} />
                  </div>
                  <span className="w-full truncate font-mono text-[12px] text-ink" title={file}>{file}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-hairline/40">
            <div className="grid grid-cols-[minmax(0,1fr)_120px] items-center bg-panel/60 px-4 py-1.5 text-[12px] font-medium text-ink-tertiary">
              <span>{t("skillsFinder.col.name")}</span>
              <span>{t("skillsFinder.col.kind")}</span>
            </div>
            {skillFiles.map((file) => {
              const selected = selectedFile === file;
              return (
                <button
                  key={file}
                  type="button"
                  data-finder-file={file}
                  onClick={() => onSelectFile(file)}
                  className={cn(
                    "grid grid-cols-[minmax(0,1fr)_120px] items-center px-4 py-2 text-start text-[13px] transition-colors motion-reduce:transition-none",
                    selected ? "bg-accent/15 text-ink" : "text-ink hover:bg-ink/[0.04]",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <FileGlyph path={file} />
                    <span className="truncate">{file}</span>
                  </span>
                  <span className="text-[12px] text-ink-secondary">
                    {file === "SKILL.md" ? t("skillsFinder.fileKind.main") : t("skillsFinder.fileKind.asset")}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {draggingOverCanvas && <DropOverlay label={t("skillsFinder.dropFilesIntoSkill", { name: activeSkill.name })} />}
      </div>
    );
  }

  const isEmpty = folders.length === 0 && skills.length === 0;

  return (
    <div
      data-finder-canvas={viewMode}
      className="@container relative flex min-h-0 flex-1 flex-col overflow-y-auto bg-app"
      onClick={(e) => { if (e.target === e.currentTarget) onClearSelection(); }}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest("[data-finder-row],[data-finder-tile]")) return;
        onContextMenuEmpty(e);
      }}
      onDragOver={handleCanvasDragOver}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDraggingOverCanvas(false);
      }}
      onDrop={handleCanvasDrop}
    >
      {isEmpty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
          {props.emptyState === "loading" || props.emptyState === "filtered" ? (
            <p role="status" className="text-[13px] text-ink-secondary">{t(props.emptyState === "loading" ? "skills.loading" : "skills.library.noMatches")}</p>
          ) : (
            <>
              <FolderOpen size={28} className="text-ink-tertiary" aria-hidden="true" />
              <p className="text-[13px] text-ink-secondary">{t("skillsFinder.emptyFolder")}</p>
              <p className="text-[12px] text-ink-tertiary touch:hidden">{t("skillsFinder.dropHint")}</p>
            </>
          )}
        </div>
      ) : viewMode === "icons" ? (
        <div
          className="grid grid-cols-[repeat(auto-fill,minmax(124px,1fr))] gap-1.5 p-4"
          onClick={(e) => { if (e.target === e.currentTarget) onClearSelection(); }}
        >
          {folders.map((folder) => {
            const over = hoverFolderId === folder.id;
            const selected = selectedIds.has(folder.id);
            return (
              <div
                key={folder.id}
                role="button"
                tabIndex={0}
                draggable={folder.kind === "bot"}
                data-finder-tile={folder.id}
                onDragStart={(e) => startDragFolder(folder, e)}
                onClick={(e) => { e.stopPropagation(); onSelect(folder.id, false, false); }}
                onDoubleClick={() => onOpenFolder(folder.location)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onOpenFolder(folder.location); } }}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onContextMenuFolder(folder, e); }}
                onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setHoverFolderId(folder.id); }}
                onDragLeave={() => setHoverFolderId((cur) => (cur === folder.id ? null : cur))}
                onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setHoverFolderId(null); onDropOnFolder(folder.location, e); }}
                className={cn(
                  "flex cursor-default select-none flex-col items-center gap-1 rounded-[8px] px-2 py-2.5 text-center transition-colors motion-reduce:transition-none",
                  over && "bg-accent/18 ring-2 ring-accent",
                  !over && !selected && "hover:bg-ink/[0.04]",
                )}
              >
                <div className={cn("flex size-16 items-center justify-center rounded-[8px]", selected && !over && "bg-ink/[0.08]")}>
                  <FolderGlyph folder={folder} size="lg" />
                </div>
                <span className={cn(
                  "max-w-full truncate rounded-[4px] px-1.5 py-0.5 text-[12px] font-medium leading-[15px] tracking-[-0.01em]",
                  selected ? "bg-accent text-accent-ink" : "text-ink",
                )}>
                  {folder.label}
                </span>
                <span className="text-[11px] tabular-nums text-ink-tertiary">
                  {folder.count === 1 ? t("skillsFinder.itemOne") : t("skillsFinder.itemCount", { count: folder.count })}
                </span>
              </div>
            );
          })}
          {skills.map((skill) => {
            const selected = selectedIds.has(skill.id);
            const isCut = cutIds.has(skill.id);
            const enabled = isEnabledHere(skill);
            return (
              <div
                key={skill.id}
                data-finder-tile={skill.id}
                role="button"
                tabIndex={0}
                draggable
                onDragStart={(e) => startDragSkill(skill, e)}
                onClick={(e) => { e.stopPropagation(); onSelect(skill.id, e.metaKey || e.ctrlKey, e.shiftKey); }}
                onDoubleClick={() => onOpenSkill(skill)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onOpenSkill(skill); } }}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onContextMenuSkill(skill, e); }}
                className={cn(
                  "flex cursor-default select-none flex-col items-center gap-1 rounded-[8px] px-2 py-2.5 text-center transition-colors motion-reduce:transition-none",
                  !selected && "hover:bg-ink/[0.04]",
                  (isCut || !enabled) && "opacity-55",
                )}
              >
                <div className={cn("flex size-16 items-center justify-center rounded-[8px]", selected && "bg-ink/[0.08]")}>
                  <SkillGlyph skill={skill} size="lg" />
                </div>
                {renamingId === skill.id ? (
                  <InlineRenameInput initial={skill.name} onCommit={(val) => onCommitRename(skill, val)} onCancel={onCancelRename} />
                ) : (
                  <span
                    className={cn(
                      "max-w-full truncate rounded-[4px] px-1.5 py-0.5 text-[12px] font-medium leading-[15px] tracking-[-0.01em]",
                      selected ? "bg-accent text-accent-ink" : "text-ink",
                    )}
                    title={skill.name}
                  >
                    {skill.name}
                  </span>
                )}
                <span className="max-w-full truncate text-[11px] text-ink-tertiary">{scopeLabel(skill)}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col pb-3">
          <div className="sticky top-0 z-10 grid h-7 grid-cols-[minmax(0,1fr)_52px] items-center gap-2 border-b border-edge bg-panel/90 px-4 text-[11px] font-medium tracking-[-0.01em] text-ink-tertiary backdrop-blur-sm @[460px]:grid-cols-[minmax(0,1fr)_128px_52px]">
            <SortHeader label={t("skillsFinder.col.name")} active={sortKey === "name"} dir={sortDir} onClick={() => onSort("name")} />
            <SortHeader
              label={location.kind === "bot" || location.kind === "device" ? t("skillsFinder.col.scope") : t("skillsFinder.col.source")}
              active={sortKey === (location.kind === "bot" || location.kind === "device" ? "scope" : "source")}
              dir={sortDir}
              onClick={() => onSort(location.kind === "bot" || location.kind === "device" ? "scope" : "source")}
              className="hidden @[460px]:flex"
            />
            <span className="text-end">{t("skillsFinder.col.active")}</span>
          </div>
          <div className="flex flex-col px-2 pt-1">
            {folders.map((folder, folderIdx) => {
              const over = hoverFolderId === folder.id;
              const selected = selectedIds.has(folder.id);
              return (
                <div
                  key={folder.id}
                  data-finder-row={folder.id}
                  role="button"
                  tabIndex={0}
                  draggable={folder.kind === "bot"}
                  onDragStart={(e) => startDragFolder(folder, e)}
                  onClick={(e) => { e.stopPropagation(); onSelect(folder.id, false, false); }}
                  onDoubleClick={() => onOpenFolder(folder.location)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onOpenFolder(folder.location); } }}
                  onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onContextMenuFolder(folder, e); }}
                  onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setHoverFolderId(folder.id); }}
                  onDragLeave={() => setHoverFolderId((cur) => (cur === folder.id ? null : cur))}
                  onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setHoverFolderId(null); onDropOnFolder(folder.location, e); }}
                  className={cn(
                    "grid cursor-default select-none grid-cols-[minmax(0,1fr)_52px] items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-[13px] tracking-[-0.01em] transition-colors motion-reduce:transition-none @[460px]:grid-cols-[minmax(0,1fr)_128px_52px]",
                    over && "bg-accent/18 ring-2 ring-inset ring-accent",
                    !over && selected && "bg-accent/18",
                    !over && !selected && folderIdx % 2 === 1 && "bg-ink/[0.025]",
                    !over && !selected && "hover:bg-ink/[0.05]",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="size-4 shrink-0" aria-hidden="true" />
                    <FolderGlyph folder={folder} size="sm" />
                    <span className="truncate font-medium text-ink">{folder.label}</span>
                  </div>
                  <span className="hidden text-[12px] tabular-nums text-ink-tertiary @[460px]:block">
                    {folder.count === 1 ? t("skillsFinder.itemOne") : t("skillsFinder.itemCount", { count: folder.count })}
                  </span>
                  <span />
                </div>
              );
            })}
            {groupedSections.map((group, groupIdx) => (
              <div key={group.label ?? `group-${groupIdx}`} className={cn(groupIdx > 0 && "mt-2")}>
                {group.label && (
                  <div className="px-2.5 pb-1 pt-2 text-[11px] font-semibold tracking-[-0.01em] text-ink-tertiary">{group.label}</div>
                )}
                {group.items.map((skill, skillIdx) => {
                  const selected = selectedIds.has(skill.id);
                  const isCut = cutIds.has(skill.id);
                  const enabled = isEnabledHere(skill);
                  const expanded = expandedRows.has(skill.id);
                  const zebra = (folders.length + skillIdx) % 2 === 1;
                  return (
                    <div key={skill.id}>
                      <div
                        data-finder-row={skill.id}
                        role="button"
                        tabIndex={0}
                        draggable
                        onDragStart={(e) => startDragSkill(skill, e)}
                        onClick={(e) => { e.stopPropagation(); onSelect(skill.id, e.metaKey || e.ctrlKey, e.shiftKey); }}
                        onDoubleClick={() => onOpenSkill(skill)}
                        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onOpenSkill(skill); } }}
                        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onContextMenuSkill(skill, e); }}
                        className={cn(
                          "grid cursor-default select-none grid-cols-[minmax(0,1fr)_52px] items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-[13px] tracking-[-0.01em] transition-colors motion-reduce:transition-none @[460px]:grid-cols-[minmax(0,1fr)_128px_52px]",
                          selected && "bg-accent/18",
                          !selected && zebra && "bg-ink/[0.025]",
                          !selected && "hover:bg-ink/[0.05]",
                          isCut && "opacity-50",
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={skill.name}
                            onClick={(e) => { e.stopPropagation(); toggleExpandRow(skill.id); }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            className="flex size-4 shrink-0 items-center justify-center rounded text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink"
                          >
                            <ChevronRight size={11} aria-hidden="true" className={cn("transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
                          </button>
                          <SkillGlyph skill={skill} size="sm" />
                          <div className="min-w-0 flex-1 ps-0.5">
                            <div className="flex items-center gap-1.5">
                              {renamingId === skill.id ? (
                                <InlineRenameInput initial={skill.name} onCommit={(val) => onCommitRename(skill, val)} onCancel={onCancelRename} />
                              ) : (
                                <span className={cn("truncate font-medium", enabled ? "text-ink" : "text-ink-secondary")}>{skill.name}</span>
                              )}
                              {skill.warnings.length > 0 && <AlertTriangle size={12} className="shrink-0 text-warning" aria-hidden="true" />}
                            </div>
                            {skill.description && (
                              <div className="truncate text-[12px] leading-[15px] text-ink-secondary">{skill.description}</div>
                            )}
                          </div>
                        </div>
                        <span className="hidden truncate text-[12px] text-ink-tertiary @[460px]:block">
                          {location.kind === "bot" || location.kind === "device" ? scopeLabel(skill) : skill.source}
                        </span>
                        <div className="flex justify-end" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
                          {skill.origin !== "computer" && skill.origin !== "library" && (
                            <Switch
                              checked={enabled}
                              aria-label={t(enabled ? "skills.library.disable" : "skills.library.enable", { skill: skill.name })}
                              onClick={() => onToggleSkill(skill)}
                            />
                          )}
                        </div>
                      </div>
                      {expanded && (
                        <div className="ms-6 border-s border-hairline/40 py-1 pe-2 ps-2">
                          <SkillFileTree
                            files={skill.files}
                            selectedFile={selected ? selectedFile : null}
                            onSelectFile={(path) => onSelectSkillFile(skill, path)}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
      {draggingOverCanvas && <DropOverlay label={t("skillsFinder.dropHere")} />}
    </div>
  );
}

function SortHeader({ label, active, dir, onClick, className }: { label: string; active: boolean; dir: FinderSortDir; onClick: () => void; className?: string }) {
  return (
    <button type="button" onClick={onClick} className={cn("flex items-center gap-1 text-start hover:text-ink", className)}>
      <span>{label}</span>
      {active && (dir === "asc" ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />)}
    </button>
  );
}

function DropOverlay({ label }: { label: string }) {
  return (
    <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-accent/10 backdrop-blur-[1px]">
      <span className="rounded-full bg-card px-4 py-1.5 text-[13px] font-medium text-ink shadow-sm">{label}</span>
    </div>
  );
}
