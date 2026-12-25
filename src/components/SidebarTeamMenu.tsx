import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, CheckCheck, LayoutTemplate, Loader2, MessagesSquare, Pause, Play, SlidersHorizontal, TextCursorInput, Trash2, UserPlus, Users } from "lucide-react";
import { isPausedHere, setPaused } from "@/lib/bot-pause";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { cn } from "@/lib/cn";
import { departmentUnread, markDepartmentRead } from "@/lib/folder-read";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { MENU_ITEM, MENU_ITEM_SEPARATOR, MENU_SHEET } from "./menu-recipe";
import { DepartmentColorMenu } from "./SidebarTeamColor";
import { navigateThreadMenu } from "./BotProjects";
import { useHeldMenuMotion } from "./MenuMotion";

export type TeamMenuState = { name: string; x: number; y: number };

export function TeamContextMenu({ menu, onClose, children }: {
  menu: TeamMenuState | null;
  onClose: () => void;
  children: (shown: TeamMenuState) => ReactNode;
}) {
  const motion = useHeldMenuMotion(menu);
  const shown = motion.value;
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element || !shown || motion.closing) return;
    const place = () => {
      const { width, height } = element.getBoundingClientRect();
      element.style.top = `${Math.max(8, Math.min(shown.y, window.innerHeight - height - 8))}px`;
      element.style.left = `${Math.max(8, Math.min(shown.x, window.innerWidth - width - 8))}px`;
    };
    place();
    window.addEventListener("resize", place);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : undefined;
    observer?.observe(element);
    return () => {
      window.removeEventListener("resize", place);
      observer?.disconnect();
    };
  }, [shown, motion.closing]);
  if (!motion.shown || !shown) return null;
  return createPortal(
    <div className={cn("fixed inset-0 z-40", motion.closing && "pointer-events-none")} onMouseDown={onClose}>
      <div
        ref={menuRef}
        role="menu"
        aria-label={shown.name}
        style={{ left: shown.x, top: shown.y }}
        className={cn("absolute max-h-[calc(100dvh-16px)] w-[256px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain text-ink", MENU_SHEET, motion.className)}
        {...motion.exitProps}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
          navigateThreadMenu(event);
        }}
      >
        {children(shown)}
      </div>
    </div>,
    document.body,
  );
}

function Label({ children }: { children: string }) {
  return <span className="min-w-0 truncate">{children}</span>;
}

/** Reads every conversation of the department's bots and its group chats; shown only while something there is unread. */
function MarkDepartmentRead({ name, className, onDone }: { name: string; className: string; onDone: () => void }) {
  const { bots, groups } = useStoreSelector((state) => ({ bots: state.bots, groups: state.groups }), sameFields);
  const dispatch = useStoreDispatch();
  const [reading, setReading] = useState(false);
  const unread = departmentUnread(name, bots, groups);
  if (!reading && unread.bots.length === 0 && unread.groups.length === 0) return null;
  const read = async () => {
    setReading(true);
    try {
      await markDepartmentRead(unread, (path, init) => api(path, init), (bot) => dispatch({ type: "botPatched", bot }), (group) => dispatch({ type: "groupPatched", group }));
      onDone();
    } catch (error) {
      dispatch({ type: "error", message: error instanceof Error ? `${t("sidebar.bot.markAllReadFailed")} ${error.message}` : t("sidebar.bot.markAllReadFailed") });
    } finally {
      setReading(false);
    }
  };
  return <button type="button" role="menuitem" data-team-mark-read className={className} disabled={reading} onClick={() => void read()}>
    {reading ? <Loader2 size={16} className="animate-spin" /> : <CheckCheck size={16} />}<Label>{reading ? t("team.markingAllRead") : t("team.markAllRead")}</Label>
  </button>;
}

/** Pause or resume every bot in the department: only the owner or an admin. */
function PauseDepartment({ name, className, onDone }: { name: string; className: string; onDone: () => void }) {
  const config = useStoreSelector((state) => state.config);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  if (useOwnerOrAdmin() !== true) return null;
  const paused = isPausedHere(config, "department", name);
  const toggle = async () => {
    setSaving(true);
    try {
      await setPaused("department", name, !paused);
      onDone();
    } catch (error) {
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  };
  return <button type="button" role="menuitem" data-team-pause={paused ? "resume" : "pause"} className={className} disabled={saving} onClick={() => void toggle()}>
    {saving ? <Loader2 size={16} className="animate-spin" /> : paused ? <Play size={16} /> : <Pause size={16} />}<Label>{t(paused ? "pause.resumeDepartment" : "pause.pauseDepartment")}</Label>
  </button>;
}

/** A department's menu, from its line's ⋯ or a right-click on its name. */
export function TeamMenuItems({ onGroupChat, onAddBots, onManagePeople, onRename, onShare, onDelete, onSetForAll, onMoveUp, onMoveDown, department, onRead }: {
  /** The department this menu is for: with it, the menu offers Mark all as read. */
  department?: string;
  onRead?: () => void;
  /** Absent, like Manage people, for someone who may not look after the department: only its owner, an admin or a Lead. */
  onAddBots?: () => void;
  /** Opens the department's own group chat, which stays out of the list until it is used. */
  onGroupChat?: () => void;
  onManagePeople?: () => void;
  /** Renaming, sharing and deleting a department stay the owner's and admins'. */
  onRename?: () => void;
  /** Absent for a department this computer's server does not have (the one list's place department, which only the app
   * keeps): sharing it would name a department the server lacks. */
  onShare?: () => void;
  onDelete?: () => void;
  onSetForAll?: () => void;
  /** Only on the phone layout, which has no Alt+Up/Down and where a touch drag of a heading can't be relied on. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const item = cn(MENU_ITEM, "hover:bg-menu-hover [&>svg]:shrink-0 [&>svg]:text-ink-secondary");
  return (
    <>
      {onAddBots && <button type="button" role="menuitem" autoFocus data-team-bots className={item} onClick={onAddBots}><Users size={16} /><Label>{t("team.addBots")}</Label></button>}
      {onManagePeople && <button type="button" role="menuitem" autoFocus={!onAddBots} data-team-people className={item} onClick={onManagePeople}><UserPlus size={16} /><Label>{t("team.people.menu")}</Label></button>}
      {onGroupChat && <button type="button" role="menuitem" data-team-group-chat className={item} onClick={onGroupChat}><MessagesSquare size={16} /><Label>{t("sidebar.newChannel.title")}</Label></button>}
      {onRename && <button type="button" role="menuitem" data-team-rename className={item} onClick={onRename}><TextCursorInput size={16} /><Label>{t("team.rename")}</Label></button>}
      {/* Whoever may rename the department may colour it; `department` is absent for one the server does not have. */}
      {onRename && department !== undefined && <DepartmentColorMenu name={department} onDone={onRead ?? (() => {})} />}
      {onSetForAll && <button type="button" role="menuitem" data-team-settings className={item} onClick={onSetForAll}><SlidersHorizontal size={16} /><Label>{t("teamSettings.menu")}</Label></button>}
      {department !== undefined && <PauseDepartment name={department} className={cn(item, "disabled:opacity-60")} onDone={onRead ?? (() => {})} />}
      {department !== undefined && <MarkDepartmentRead name={department} className={cn(item, "disabled:opacity-60")} onDone={onRead ?? (() => {})} />}
      {onShare && <button type="button" role="menuitem" data-team-save-template className={item} onClick={onShare}><LayoutTemplate size={16} /><Label>{t("team.saveAsTemplate")}</Label></button>}
      {onMoveUp && <button type="button" role="menuitem" data-team-move-up className={item} onClick={onMoveUp}><ArrowUp size={16} /><Label>{t("team.moveUp")}</Label></button>}
      {onMoveDown && <button type="button" role="menuitem" data-team-move-down className={item} onClick={onMoveDown}><ArrowDown size={16} /><Label>{t("team.moveDown")}</Label></button>}
      {onDelete && <><div role="separator" className={MENU_ITEM_SEPARATOR} /><button type="button" role="menuitem" data-team-delete className={cn(item, "text-danger [&>svg]:text-danger")} onClick={onDelete}><Trash2 size={16} /><Label>{t("team.delete")}</Label></button></>}
    </>
  );
}
