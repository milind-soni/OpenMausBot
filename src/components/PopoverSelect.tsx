import { Check, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { returnMenuFocus, useMenuPress, type MenuPress } from "./menu-press";
import { MENU_ITEM, MENU_LABEL, MENU_SHEET } from "./menu-recipe";
import { nextMenuIndex } from "./SidebarPopoverMenu";

export type PopoverSelectOption = { value: string; label: string };

export type PopoverSelectSection = { heading?: string; options: readonly PopoverSelectOption[] };

const PILL =
  "flex h-8 max-w-full items-center gap-1 rounded-full border border-hairline/40 bg-raised/60 pl-2.5 pr-2 font-medium text-ink hover:bg-raised disabled:cursor-default disabled:opacity-50";

export function PopoverSelect({
  value,
  onValueChange,
  sections,
  "aria-label": ariaLabel,
  title,
  className,
  "data-testid": dataTestId,
  disabled = false,
  placeholder,
}: {
  value: string;
  onValueChange: (next: string) => void;
  sections: readonly PopoverSelectSection[];
  "aria-label": string;
  title?: string;
  className?: string;
  "data-testid"?: string;
  disabled?: boolean;
  /** Shown on the trigger when `value` matches no option. */
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const motion = useMenuMotion(open);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusSelected = useRef(false);
  const close = useCallback((refocus = false, how: MenuPress = "keyboard") => {
    setOpen(false);
    if (refocus) returnMenuFocus(triggerRef.current, how, menuRef.current, { preventScroll: true });
  }, []);
  const press = useMenuPress((how) => {
    if (disabled) return;
    if (open) close(true, how);
    else {
      focusSelected.current = true;
      setOpen(true);
    }
  }, { focusesMenu: true, open });
  const options = useMemo(() => sections.flatMap((section) => section.options), [sections]);
  const triggerLabel = useMemo(() => {
    const hit = options.find((option) => option.value === value);
    return hit ? hit.label : placeholder ?? "";
  }, [options, placeholder, value]);

  useLayoutEffect(() => {
    if (!open || !focusSelected.current) return;
    focusSelected.current = false;
    const rows = menuRef.current ? [...menuRef.current.querySelectorAll<HTMLButtonElement>('[role="option"]')] : [];
    const selected = options.findIndex((option) => option.value === value);
    rows[selected >= 0 ? selected : 0]?.focus({ preventScroll: true });
  });

  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close(true);
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [close, open]);

  const choose = (next: string, how: MenuPress) => {
    close(true, how);
    if (next !== value) onValueChange(next);
  };

  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const rows = menuRef.current ? [...menuRef.current.querySelectorAll<HTMLButtonElement>('[role="option"]')] : [];
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = nextMenuIndex(event.key, current, rows.length);
    if (next !== null) {
      event.preventDefault();
      event.stopPropagation();
      rows[next]?.focus({ preventScroll: true });
      rows[next]?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  };

  return (
    <div ref={rootRef} className={cn("relative inline-flex min-w-0", className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={dataTestId}
        {...press.triggerProps}
        className={cn(PILL, open && "bg-raised")}
      >
        <span className="min-w-0 truncate text-[13px] leading-4">{triggerLabel}</span>
        <ChevronDown size={14} aria-hidden className="shrink-0 text-ink-secondary" />
      </button>
      {motion.shown && (
        <div
          ref={menuRef}
          role="listbox"
          aria-label={ariaLabel}
          onKeyDown={onMenuKey}
          className={cn("absolute right-0 top-full z-40 mt-1 min-w-[min(100%,236px)] max-w-[min(320px,calc(100vw-24px))] max-h-[min(320px,calc(100vh-24px))] overflow-y-auto overscroll-contain", MENU_SHEET, motion.className)}
          {...motion.exitProps}
        >
          {sections.map((section, index) => (
            <div key={section.heading ?? `section-${index}`} className="flex flex-col gap-0.5">
              {section.heading ? <div className={cn(MENU_LABEL, index === 0 && "pt-0.5")}>{section.heading}</div> : null}
              {section.options.map((option) => {
                const selected = option.value === value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={(event) => choose(option.value, event.detail === 0 ? "keyboard" : "click")}
                    className={cn(
                      MENU_ITEM,
                      "justify-between",
                      selected ? "bg-menu-active text-ink" : "text-ink hover:bg-menu-hover",
                    )}
                  >
                    <span className="truncate">{option.label}</span>
                    {selected ? <Check size={14} className="shrink-0 text-accent" aria-hidden /> : <span className="size-3.5 shrink-0" aria-hidden />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}