import { ChevronRight, FileCode2, FileText, Folder, FolderOpen, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { buildFileTree, isCodeFile, type SkillFileTreeNode } from "./finder-tree";

function TreeBranch({
  nodes,
  depth,
  selectedFile,
  editable,
  expanded,
  onToggleDir,
  onSelectFile,
  onDeleteFile,
  compact,
}: {
  nodes: readonly SkillFileTreeNode[];
  depth: number;
  selectedFile: string | null;
  editable?: boolean;
  expanded: ReadonlySet<string>;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string) => void;
  onDeleteFile?: (path: string) => void;
  compact?: boolean;
}) {
  return (
    <>
      {nodes.map((node) => {
        const indent = depth * 14;
        if (node.kind === "dir") {
          const open = expanded.has(node.path);
          return (
            <div key={`dir:${node.path}`}>
              <button
                type="button"
                aria-expanded={open}
                onClick={() => onToggleDir(node.path)}
                style={{ paddingInlineStart: `${indent + 6}px` }}
                className={cn(
                  "flex w-full items-center gap-1.5 rounded-[5px] pe-2 text-start tracking-[-0.01em] text-ink-secondary hover:bg-ink/[0.05] hover:text-ink",
                  compact ? "h-6 text-[12px]" : "h-6.5 text-[12.5px]",
                )}
              >
                <ChevronRight size={11} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
                {open
                  ? <FolderOpen size={compact ? 12 : 13} className="shrink-0 text-accent-text/85" aria-hidden="true" />
                  : <Folder size={compact ? 12 : 13} className="shrink-0 text-accent-text/85" aria-hidden="true" />}
                <span className="truncate">{node.name}</span>
              </button>
              {open && (
                <TreeBranch
                  nodes={node.children}
                  depth={depth + 1}
                  selectedFile={selectedFile}
                  editable={editable}
                  expanded={expanded}
                  onToggleDir={onToggleDir}
                  onSelectFile={onSelectFile}
                  onDeleteFile={onDeleteFile}
                  compact={compact}
                />
              )}
            </div>
          );
        }
        const active = selectedFile === node.path;
        const CodeIcon = isCodeFile(node.path) ? FileCode2 : FileText;
        return (
          <div key={`file:${node.path}`} className="group flex items-center gap-1">
            <button
              type="button"
              data-finder-tree-file={node.path}
              onClick={() => onSelectFile(node.path)}
              style={{ paddingInlineStart: `${indent + 20}px` }}
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 rounded-[5px] pe-2 text-start tracking-[-0.01em]",
                compact ? "h-6 text-[12px]" : "h-6.5 text-[12.5px]",
                active ? "bg-accent/18 font-medium text-ink" : "text-ink-secondary hover:bg-ink/[0.05] hover:text-ink",
              )}
            >
              <CodeIcon size={compact ? 12 : 13} className={cn("shrink-0", isCodeFile(node.path) ? "text-accent-text" : "text-ink-secondary")} aria-hidden="true" />
              <span className="truncate" title={node.path}>{node.name}</span>
            </button>
            {editable && onDeleteFile && node.path !== "SKILL.md" && (
              <button
                type="button"
                aria-label={t("skillsFinder.deleteFile", { file: node.path })}
                onClick={() => onDeleteFile(node.path)}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-tertiary opacity-0 hover:bg-danger/10 hover:text-danger focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100"
              >
                <Trash2 size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

export function SkillFileTree({
  files,
  selectedFile,
  editable,
  onSelectFile,
  onDeleteFile,
  compact = false,
}: {
  files: readonly string[];
  selectedFile: string | null;
  editable?: boolean;
  onSelectFile: (path: string) => void;
  onDeleteFile?: (path: string) => void;
  compact?: boolean;
}) {
  const nodes = useMemo(() => buildFileTree(files), [files]);
  const defaultOpen = useMemo(() => {
    const dirs = new Set<string>();
    const collect = (list: readonly SkillFileTreeNode[]) => {
      for (const node of list) {
        if (node.kind === "dir") {
          dirs.add(node.path);
          collect(node.children);
        }
      }
    };
    collect(nodes);
    return dirs;
  }, [nodes]);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const expanded = useMemo(() => {
    const out = new Set<string>();
    for (const dir of defaultOpen) if (!closed.has(dir)) out.add(dir);
    return out;
  }, [defaultOpen, closed]);

  const toggleDir = (path: string) => {
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-0.5">
      <TreeBranch
        nodes={nodes}
        depth={0}
        selectedFile={selectedFile}
        editable={editable}
        expanded={expanded}
        onToggleDir={toggleDir}
        onSelectFile={onSelectFile}
        onDeleteFile={onDeleteFile}
        compact={compact}
      />
    </div>
  );
}
