import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TextCursorInput } from "lucide-react";
import { useBackLayer } from "@/hooks/use-back-layer";
import { opensRowMenuFromKey } from "@/lib/bulk-select";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isTypeaheadKey, typeaheadMatch, typeaheadText, type Typeahead } from "@/lib/menu-keys";
import { imeComposing } from "@/lib/send-key";
import { MENU_ICON, MENU_ITEM, MENU_SHEET } from "./menu-recipe";
import { useHeldMenuMotion } from "./MenuMotion";
import { quietFocus } from "./menu-press";
import { nextMenuIndex } from "./SidebarPopoverMenu";

const VIEWPORT_MARGIN = 8;

const isRtl = (el: Element | null) => Boolean(el && typeof getComputedStyle === "function" && getComputedStyle(el).direction === "rtl");

export interface ContextMenuAt {
  left: number;
  top: number;
  keyboard?: boolean;
  returnTo?: HTMLElement | null;
}

export interface ContextMenuItem {
  key: string;
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export function renameMenuItem(onSelect: () => void): ContextMenuItem {
  return { key: "rename", label: t("rename.aria"), icon: <TextCursorInput size={16} aria-hidden="true" className={MENU_ICON} />, onSelect };
}

export function contextMenuFromMouse(event: ReactMouseEvent<HTMLElement>): ContextMenuAt {
  event.preventDefault();
  return { left: event.clientX, top: event.clientY, keyboard: false, returnTo: event.currentTarget };
}

export function contextMenuFromKey(event: ReactKeyboardEvent<HTMLElement>, anchor: HTMLElement | null = event.currentTarget): ContextMenuAt | null {
  if (!opensRowMenuFromKey(event.key, event.shiftKey, false) || !anchor) return null;
  event.preventDefault();
  event.stopPropagation();
  const rect = anchor.getBoundingClientRect();
  return { left: isRtl(anchor) ? rect.right : rect.left, top: rect.bottom, keyboard: true, returnTo: anchor };
}

function focusReturnTarget(target: HTMLElement | null | undefined, keyboard: boolean | undefined): void {
  if (!target?.isConnected) return;
  if (!keyboard) quietFocus(target);
  target.focus();
}

const menuButtons = (menu: HTMLElement | null) => menu ? [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')] : [];

export function ThreadContextMenu({ menu, label, items, onClose }: {
  menu: ContextMenuAt | null;
  label: string;
  items: readonly ContextMenuItem[];
  onClose: () => void;
}) {
  const open = menu && items.length > 0 ? menu : null;
  const motion = useHeldMenuMotion(open);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const typed = useRef<Typeahead | null>(null);

  const dismiss = (restore: boolean, current = open) => {
    closeRef.current();
    if (restore) focusReturnTarget(current?.returnTo, current?.keyboard);
  };

  useBackLayer(open ? 1 : 0, () => dismiss(true));

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!open || !el) return;
    const place = () => {
      const { width, height } = el.getBoundingClientRect();
      const rail = typeof getComputedStyle === "function"
        ? Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--rail-beside")) || 0 : 0;
      const minLeft = Math.max(VIEWPORT_MARGIN, rail + VIEWPORT_MARGIN);
      const maxLeft = Math.max(minLeft, window.innerWidth - width - VIEWPORT_MARGIN);
      const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
      const anchorLeft = open.keyboard && isRtl(el) ? open.left - width : open.left;
      el.style.left = `${Math.min(Math.max(anchorLeft, minLeft), maxLeft)}px`;
      el.style.top = `${Math.min(Math.max(open.top, VIEWPORT_MARGIN), maxTop)}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, items.length]);

  useEffect(() => {
    if (!open) return;
    typed.current = null;
    menuButtons(menuRef.current)[0]?.focus();
    const outside = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      dismiss(false, open);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      if (open.returnTo && event.target instanceof Node && !event.target.contains(open.returnTo)) return;
      dismiss(false, open);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || imeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true, open);
    };
    const onBlur = () => dismiss(false, open);
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", onEscape, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (imeComposing(event.nativeEvent)) return;
    if (event.key === "Tab") { event.preventDefault(); event.stopPropagation(); dismiss(true); return; }
    const buttons = menuButtons(menuRef.current);
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next = nextMenuIndex(event.key, at, buttons.length);
    if (next === null && isTypeaheadKey(event)) {
      typed.current = typeaheadText(typed.current, event.key, event.timeStamp);
      next = typeaheadMatch(buttons.map((button) => button.textContent ?? ""), at, typed.current.text);
    }
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[next]?.focus();
  };

  if (!motion.shown || !motion.value) return null;
  return createPortal(
    <div ref={menuRef} role="menu" aria-label={label} data-thread-overlay data-thread-context-menu data-look="menu"
      style={{ left: motion.value.left, top: motion.value.top }} onKeyDown={onKeyDown} onContextMenu={(event) => event.preventDefault()}
      className={cn("fixed z-[60] max-h-[calc(100dvh-16px)] min-w-[180px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain", MENU_SHEET, motion.className)}
      {...motion.exitProps}>
      {items.map((item) => (
        <button key={item.key} type="button" role="menuitem" data-menu-key={item.key}
          onClick={() => { closeRef.current(); item.onSelect(); }}
          className={cn(MENU_ITEM, "touch:min-h-10 text-ink hover:bg-menu-hover")}>
          {item.icon}
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

export interface ThreadRenameRowProps {
  ref: (el: HTMLElement | null) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

export function useThreadRenameMenu<T>(items: readonly T[], { keyOf, titleOf, canRename, itemsFor }: {
  keyOf: (item: T) => string;
  titleOf: (item: T) => string;
  canRename: (item: T) => boolean;
  itemsFor?: (item: T, renamable: boolean, startRename: () => void) => ContextMenuItem[];
}) {
  const [menuState, setMenuState] = useState<{ key: string; at: ContextMenuAt } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLElement | null>());

  const startRename = (item: T) => {
    if (!canRename(item)) return;
    setMenuState(null);
    setRenaming(keyOf(item));
  };

  const buildItems = (item: T): ContextMenuItem[] => {
    const renamable = canRename(item);
    if (itemsFor) return itemsFor(item, renamable, () => startRename(item));
    return renamable ? [renameMenuItem(() => startRename(item))] : [];
  };

  const menuTarget = menuState ? items.find((item) => keyOf(item) === menuState.key) : undefined;
  const menuItems = menuTarget ? buildItems(menuTarget) : [];
  const rawRenaming = renaming ? items.find((item) => keyOf(item) === renaming) : undefined;
  const renamingTarget = rawRenaming && canRename(rawRenaming) ? rawRenaming : undefined;

  useEffect(() => { if (menuState && menuItems.length === 0) setMenuState(null); }, [menuState, menuItems.length]);
  useEffect(() => { if (renaming && !renamingTarget) setRenaming(null); }, [renaming, renamingTarget]);

  const finishRename = (item: T, next: string | null, refocus: boolean | undefined, commit: (title: string) => void) => {
    const key = keyOf(item);
    setRenaming(null);
    if (next && canRename(item)) commit(next);
    if (refocus) requestAnimationFrame(() => rowRefs.current.get(key)?.focus());
  };

  const rowProps = (item: T): ThreadRenameRowProps => {
    const key = keyOf(item);
    return {
      ref: (el) => { if (el) rowRefs.current.set(key, el); else rowRefs.current.delete(key); },
      onContextMenu: (event) => {
        if (buildItems(item).length === 0) return;
        setMenuState({ key, at: contextMenuFromMouse(event) });
      },
      onKeyDown: (event) => {
        if (buildItems(item).length === 0) return;
        const at = contextMenuFromKey(event);
        if (at) setMenuState({ key, at });
      },
    };
  };

  const menu = (
    <ThreadContextMenu
      menu={menuTarget && menuState && menuItems.length > 0 ? menuState.at : null}
      label={t("task.actions", { title: menuTarget ? titleOf(menuTarget) : "" })}
      items={menuItems}
      onClose={() => setMenuState(null)}
    />
  );

  return { menu, renamingKey: renamingTarget ? renaming : null, startRename, finishRename, rowProps };
}
