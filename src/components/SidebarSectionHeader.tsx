import { ChevronRight, Folder, FolderOpen, GripVertical, LayoutTemplate, MoreHorizontal, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  sidebarAttentionLabel,
  type SidebarSectionAttention,
} from "@/lib/sidebar-attention";
import type { MausColor } from "@/lib/mascot";
import type { SectionNaming } from "./SidebarBotDrag";
import { DepartmentColorDot } from "./SidebarTeamColor";

export function SidebarSectionHeader({
  name,
  count,
  collapsed,
  attention,
  alert,
  onToggle,
  reorderable: canReorder,
  dragging,
  onDragStart,
  onDragEnd,
  onMove,
  onDelete,
  onShare,
  onContextMenu,
  line = false,
  onMenu,
  reserveMenu = false,
  menuOpen = false,
  naming,
  dropInto = false,
  department = false,
  color,
  quiet: placeQuiet = false,
  tucked: tuckedCard = false,
}: {
  name: string;
  /** How many rows the section holds, for a section whose size is the point of it. */
  count?: number;
  collapsed: boolean;
  attention?: SidebarSectionAttention;
  alert?: boolean;
  onToggle?: () => void;
  reorderable: boolean;
  dragging: boolean;
  onDragStart?: (event: DragEvent<HTMLElement>) => void;
  onDragEnd?: () => void;
  onMove?: (direction: -1 | 1) => void;
  onDelete?: () => void;
  onShare?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  line?: boolean;
  onMenu?: (button: HTMLButtonElement) => void;
  /** Keep the ⋯ button's space when this line has none, so chevrons line up with lines that do (Simple). */
  reserveMenu?: boolean;
  menuOpen?: boolean;
  /** A name field in place of the name, for a department being made or renamed. */
  naming?: SectionNaming;
  /** A dragged bot would go into this department. */
  dropInto?: boolean;
  department?: boolean;
  /** The department's own colour, a solid dot before its name; none leaves the heading as it was. */
  color?: MausColor;
  /** A department under a place's header (PlaceGroups.tsx): one step quieter, so the place stays the landmark. */
  quiet?: boolean;
  /** No heading at rest: the `group/card` around it shows it under the pointer, on keyboard focus and on touch. */
  tucked?: boolean;
}) {
  const reorderable = canReorder && !naming;
  const quiet = placeQuiet, tucked = tuckedCard;
  const Mark = collapsed ? Folder : FolderOpen;
  // A tucked heading is a small label over its card. A department's always shows, so its card has a name at rest.
  const nameType = tucked ? "text-[12px] leading-4 font-medium text-ink-secondary" : department && quiet ? "text-[13px] leading-[18px] font-medium text-ink-secondary" : department ? "text-[15px] leading-5 font-semibold text-ink" : "text-[13px] leading-[18px] text-ink-secondary";
  const markSize = tucked ? 12 : quiet ? 15 : 18, markTone = quiet || tucked ? "text-ink-tertiary" : "text-ink-secondary";
  const attentionLabel = attention ? sidebarAttentionLabel(attention) : "";
  const onHeaderKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!reorderable || !event.altKey) return;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onMove?.(-1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      onMove?.(1);
    }
  };
  const toggleTitle = reorderable
    ? collapsed
      ? t("sidebar.section.expandReorder", { name })
      : t("sidebar.section.collapseReorder", { name })
    : collapsed
      ? t("sidebar.section.expand", { name })
      : t("sidebar.section.collapse", { name });

  const counted = count !== undefined;
  const size = counted && <span data-section-count="" className="shrink-0 text-[12px] leading-4 tabular-nums text-ink-tertiary">{count}</span>;
  const dot = department && color && !tuckedCard && <DepartmentColorDot color={color} />; // a tucked heading sits in a card that wears the colour itself
  const dropMark = dropInto ? "bg-accent/10 outline outline-2 -outline-offset-2 outline-accent/70" : undefined;

  if (line) {
    const mark = department && (
      <><span data-section-mark-icon="" className={cn(tucked ? "flex w-4 shrink-0 justify-center" : "me-1 flex w-9 shrink-0 justify-center", markTone)}><Mark size={markSize} aria-hidden="true" /></span>{dot}</>
    );
    const chevron = onToggle && <SectionChevron open={!collapsed} className="text-ink-tertiary group-hover/section:text-ink-secondary" />;
    return (
      <div
        data-section={name}
        data-sidebar-section-line=""
        data-section-drop={dropInto ? "" : undefined}
        tabIndex={onContextMenu ? -1 : undefined}
        onContextMenu={naming ? undefined : onContextMenu}
        draggable={reorderable || undefined}
        onDragStart={reorderable ? onDragStart : undefined}
        onDragEnd={reorderable ? onDragEnd : undefined}
        className={cn(
          "group/section flex items-center gap-1.5 px-2",
          tucked ? "h-6 rounded-[6px] ps-2.5" : department && quiet ? "h-[30px] rounded-[6px] hover:bg-raised/50 touch:h-9" : department ? "mt-3 h-9 rounded-xl hover:bg-ink/[0.06] touch:h-10" : "h-[30px] rounded-[6px] pb-1.5 pt-2 hover:bg-raised/50",
          reorderable && "cursor-grab", dragging && "opacity-40", naming && !department && "py-0.5", dropMark,
          tucked && !department && "max-h-0 overflow-hidden py-0 transition-[max-height] duration-0 motion-reduce:transition-none group-hover/card:max-h-6 group-hover/card:delay-500 group-has-[:focus-visible]/card:max-h-6 touch:max-h-6",
        )}
      >
        {naming ? <>{mark}<SectionNameField {...naming} /></> : onToggle ? (
          <button
            type="button"
            onClick={onToggle}
            onKeyDown={onHeaderKeyDown}
            aria-expanded={!collapsed}
            aria-keyshortcuts={reorderable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
            title={tucked ? undefined : toggleTitle}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
          >
            {mark}
            <span className={cn("min-w-0 truncate", nameType)}>{name}</span>
            {chevron}
            <span data-section-trail="" className="ms-auto flex min-w-10 shrink-0 items-center justify-end gap-1.5">
              {size}
              {collapsed && <SectionAttention attention={attention} label={attentionLabel} alert={alert} />}
            </span>
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {mark}
            <span className={cn("min-w-0 truncate", nameType)}>{name}</span>
            {size}
            {attentionLabel && <span className="sr-only">{attentionLabel}</span>}
          </div>
        )}
        {onMenu && !naming && (
          <button
            type="button"
            aria-label={t("team.actions", { name })}
            title={t("team.actions", { name })}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(event) => onMenu(event.currentTarget)}
            className="flex size-6 shrink-0 items-center justify-center rounded-[6px] text-ink-tertiary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus group-hover/section:opacity-100 group-focus-within/section:opacity-100 aria-expanded:bg-raised aria-expanded:text-ink aria-expanded:opacity-100 touch:opacity-100"
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
        )}
        {!onMenu && reserveMenu && !naming && <span aria-hidden="true" className="w-6 shrink-0" />}
      </div>
    );
  }

  const mark = department && <><Mark size={markSize} aria-hidden="true" data-section-mark-icon="" className={cn("shrink-0", markTone)} />{dot}</>;
  return (
    <div className={cn("group/heading flex items-center gap-1 rounded-md px-2", dropMark)} data-section={name} data-section-drop={dropInto ? "" : undefined} tabIndex={onContextMenu ? -1 : undefined} onContextMenu={naming ? undefined : onContextMenu}>
      {naming ? <>{mark}<SectionNameField {...naming} /></> : onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          onKeyDown={onHeaderKeyDown}
          aria-expanded={!collapsed}
          aria-keyshortcuts={reorderable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          title={toggleTitle}
          className="flex min-w-0 flex-1 items-center gap-1.5 min-h-8 rounded-md px-1 text-start hover:bg-ink/[0.06] touch:min-h-10"
        >
          {mark}
          <span className={cn("truncate", nameType)}>
            {name}
          </span>
          {size}
          <SectionChevron open={!collapsed} className="text-ink-secondary" />
          <SectionAttention attention={attention} label={attentionLabel} alert={alert} />
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-0.5">
          {mark}
          <span className={cn("truncate", nameType)}>
            {name}
          </span>
          {size}
          {attentionLabel && <span className="sr-only">{attentionLabel}</span>}
        </div>
      )}
      {onShare && !naming && (
        <button
          type="button"
          onClick={onShare}
          aria-label={t("template.saveDepartment", { name })}
          title={t("template.saveDepartment", { name })}
          className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <LayoutTemplate size={13} aria-hidden="true" />
        </button>
      )}
      {onDelete && !naming && (
        <button
          type="button"
          onClick={onDelete}
          aria-label={t("sidebar.section.deleteAria", { name })}
          title={t("sidebar.section.deleteAria", { name })}
          className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-danger/10 hover:text-danger"
        >
          <Trash2 size={13} aria-hidden="true" />
        </button>
      )}
      {reorderable && (
        <span
          aria-hidden="true"
          draggable
          title={t("sidebar.section.dragToReorder")}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          className={cn(
            "flex size-6 shrink-0 cursor-grab items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink opacity-0 group-hover/heading:opacity-100 group-focus-within/heading:opacity-100 touch:opacity-100",
            dragging && "opacity-40",
          )}
        >
          <GripVertical size={13} />
        </span>
      )}
    </div>
  );
}

/** One chevron that turns: it points at the name while folded and down while open, and never trades places. */
function SectionChevron({ open, className }: { open: boolean; className: string }) {
  return (
    <ChevronRight
      size={12}
      aria-hidden="true"
      data-section-chevron={open ? "open" : "closed"}
      className={cn("chevron-turn shrink-0 motion-reduce:transition-none", open ? "rotate-90" : "rtl:-scale-x-100", className)}
    />
  );
}

function SectionNameField({ value, label, onCommit, onCancel }: SectionNaming) {
  const [draft, setDraft] = useState(value);
  const field = useRef<HTMLInputElement>(null);
  const settled = useRef(false);
  // A menu that just closed hands focus back to its opener after this field mounts.
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const settle = (save: boolean) => {
    if (settled.current) return;
    settled.current = true;
    if (save) onCommit(draft);
    else onCancel();
  };
  return (
    <input
      ref={field}
      data-section-name-field=""
      value={draft}
      maxLength={60}
      aria-label={label}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => settle(true)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          settle(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          settle(false);
        }
      }}
      className="-ms-1.5 h-8 min-w-0 flex-1 rounded-md bg-ink/[0.05] px-1.5 text-[15px] font-semibold leading-5 text-ink outline-none ring-1 ring-accent/60"
    />
  );
}

type SectionMark = "waiting" | "unread" | "working";

const SECTION_MARK: Record<SectionMark, string> = {
  waiting: "size-2 bg-warning",
  unread: "size-2 bg-accent",
  working: "size-1.5 animate-pulse bg-success motion-reduce:animate-none",
};

/** Waiting and unread each keep their own dot, so a wait never hides unread rows; working shows only when neither does. */
function sectionMarks(attention: SidebarSectionAttention | undefined): SectionMark[] {
  if (!attention) return [];
  const marks: SectionMark[] = [];
  if (attention.waiting > 0) marks.push("waiting");
  if (attention.unread > 0) marks.push("unread");
  if (marks.length === 0 && attention.working > 0) marks.push("working");
  return marks;
}

/** How many rows inside need the person: unread or waiting on them. */
function needsYouCount(attention: SidebarSectionAttention | undefined): number {
  return attention ? attention.needsYou ?? attention.unread + attention.waiting : 0;
}

function SectionAttention({ attention, label, alert }: { attention?: SidebarSectionAttention; label: string; alert?: boolean }) {
  const marks = alert ? [] : sectionMarks(attention);
  const needs = alert ? 0 : needsYouCount(attention);
  return (
    <>
      {needs > 0 && <span aria-hidden="true" title={label} data-section-needs="" className="shrink-0 text-[12px] leading-4 tabular-nums text-ink-tertiary">{needs}</span>}
      {marks.map((mark) => (
        <span key={mark} aria-hidden="true" title={label} data-section-mark={mark} className="flex size-4 shrink-0 items-center justify-center">
          <span className={cn("rounded-full", SECTION_MARK[mark])} />
        </span>
      ))}
      {label && <span className="sr-only">{label}</span>}
      {alert && (
        <>
          <span data-testid="section-alert" aria-hidden="true" className="size-2 shrink-0 rounded-full bg-danger" />
          <span className="sr-only">{t("computer.routines.needsYou")}</span>
        </>
      )}
    </>
  );
}
