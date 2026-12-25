import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { navigateThreadMenu } from "../BotProjects";
import { MENU_ITEM, MENU_ITEM_SEPARATOR, MENU_SHEET } from "../menu-recipe";

/** Where a menu opens: its corner nearest the start of a line, or with `end` the one at its end. */
export interface MenuPoint { x: number; y: number; end?: boolean }
export interface RowMenuItem { label: string; icon: ReactNode; onSelect: () => void; danger?: boolean }

/** Under a button at the end of a row or a header. */
export function under(button: HTMLElement): MenuPoint {
  const box = button.getBoundingClientRect(), rtl = getComputedStyle(button).direction === "rtl";
  return { x: rtl ? box.left : box.right, y: box.bottom + 6, end: !rtl };
}

/** A row's own menu, at the pointer or under the button that opens it. */
export function RowMenu({ at, label, items, onClose, ...data }: { at: MenuPoint; label: string; items: readonly RowMenuItem[]; onClose: () => void } & Record<`data-${string}`, string>) {
  const sheet = useRef<HTMLDivElement>(null);
  usePopoverDismiss(true, sheet, onClose);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheet.current?.querySelector("button")?.focus();
    return () => { if (opener?.isConnected && (document.activeElement === document.body || document.activeElement === null)) opener.focus(); };
  }, []);
  useLayoutEffect(() => {
    const box = sheet.current?.getBoundingClientRect();
    if (!sheet.current || !box) return;
    const left = at.end ? at.x - box.width : at.x;
    sheet.current.style.left = `${Math.max(8, Math.min(left, window.innerWidth - box.width - 8))}px`;
    sheet.current.style.top = `${Math.max(8, Math.min(at.y, window.innerHeight - box.height - 8))}px`;
  }, [at]);
  if (!items.length) return null;
  return createPortal(
    <div ref={sheet} role="menu" data-look="menu" {...data} aria-label={label} onKeyDown={navigateThreadMenu}
      style={{ left: at.x, top: at.y }} className={cn("fixed z-[60] w-max min-w-[180px]", MENU_SHEET)}>
      {items.map((item, index) => (
        <div key={item.label} className="contents">
          {item.danger && index > 0 && <div role="separator" className={MENU_ITEM_SEPARATOR} />}
          <button type="button" role="menuitem" onClick={() => { onClose(); item.onSelect(); }} className={cn(MENU_ITEM, "outline-none hover:bg-menu-hover touch:min-h-10", item.danger ? "text-danger" : "text-ink")}>
            <span className={cn("flex", !item.danger && "text-ink-secondary")}>{item.icon}</span>{item.label}
          </button>
        </div>
      ))}
    </div>, document.body,
  );
}
