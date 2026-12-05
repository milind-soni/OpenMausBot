import { Check, ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { useMenuPress } from "./menu-press";
import { MENU_ITEM, MENU_LABEL, MENU_SHEET } from "./menu-recipe";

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
  const press = useMenuPress(() => !disabled && setOpen((shown) => !shown));
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerLabel = useMemo(() => {
    for (const section of sections) {
      const hit = section.options.find((option) => option.value === value);
      if (hit) return hit.label;
    }
    return placeholder ?? "";
  }, [placeholder, sections, value]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const choose = (next: string) => {
    setOpen(false);
    if (next !== value) onValueChange(next);
  };

  return (
    <div ref={rootRef} className={cn("relative inline-flex min-w-0", className)}>
      <button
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
          role="listbox"
          aria-label={ariaLabel}
          className={cn("absolute right-0 top-full z-40 mt-1 min-w-[min(100%,236px)] max-w-[min(320px,calc(100vw-24px))] overflow-hidden", MENU_SHEET, motion.className)}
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
                    onClick={() => choose(option.value)}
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