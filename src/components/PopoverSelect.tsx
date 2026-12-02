import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { MENU_ROW, MENU_SHEET } from "./menu-recipe";

export type PopoverSelectOption = { value: string; label: string };

type Place = { top: number; left: number; width: number };

/** A compact picker whose list uses the same rounded menu surface as the rest of the app, not the platform select popup. */
export function PopoverSelect({ "aria-label": ariaLabel, value, options, onChange, className, "data-testid": testId }: {
  "aria-label": string;
  value: string;
  options: readonly PopoverSelectOption[];
  onChange(value: string): void;
  className?: string;
  "data-testid"?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<Place | null>(null);
  const motion = useMenuMotion(open);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const selected = Math.max(0, options.findIndex((option) => option.value === value));
  const label = options[selected]?.label ?? "";

  useLayoutEffect(() => {
    if (!open) return;
    const measure = (event?: Event) => {
      if (event?.target instanceof Node && list.current?.contains(event.target)) return;
      const box = trigger.current?.getBoundingClientRect();
      if (!box) return;
      const width = box.width;
      const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8));
      setPlace({ top: box.bottom + 4, left, width });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && !root.current?.contains(target) && !list.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = options.length - 1;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        setActive(selected);
        setOpen(true);
      }
      return;
    }
    if (event.key === "ArrowDown") setActive((at) => Math.min(last, at + 1));
    else if (event.key === "ArrowUp") setActive((at) => Math.max(0, at - 1));
    else if (event.key === "Home") setActive(0);
    else if (event.key === "End") setActive(last);
    else if (event.key === "Enter" || event.key === " ") pick(options[active]?.value ?? "");
    else if (event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
    } else if (event.key === "Tab") {
      setOpen(false);
      return;
    } else return;
    event.preventDefault();
  };

  return (
    <div ref={root} data-testid={testId} className={cn("relative min-w-0", className)}>
      <button ref={trigger} type="button" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined} aria-label={ariaLabel}
        onClick={() => { if (open) setOpen(false); else { setActive(selected); setOpen(true); } }}
        onKeyDown={onKeyDown}
        onKeyUp={(event) => { if (event.key === " ") event.preventDefault(); }}
        className="flex h-7 w-full min-w-0 items-center rounded-md bg-ink/[0.05] py-1.5 pl-2.5 pr-8 text-left text-[13px] text-ink hover:bg-ink/[0.08] focus-visible:outline-none focus-visible:ring-[1.5px] focus-visible:ring-focus">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
      </button>
      {motion.shown && createPortal(
        <ul ref={list} id={listId} role="listbox" aria-label={ariaLabel} data-popover-select=""
          onMouseDown={(event) => event.preventDefault()}
          style={{ position: "fixed", top: place?.top, left: place?.left, width: place?.width, visibility: place ? undefined : "hidden" }}
          className={cn("z-50 max-h-60 overflow-y-auto", MENU_SHEET, motion.className)}
          {...motion.exitProps}>
          {options.map((option, index) => (
            <li key={option.value || "_all"} role="presentation">
              <button type="button" id={`${listId}-${index}`} role="option" data-value={option.value} aria-selected={value === option.value}
                className={cn(MENU_ROW, "w-full", (value === option.value || index === active) && "bg-menu-active font-medium")}
                onMouseMove={() => { if (index !== active) setActive(index); }}
                onClick={() => pick(option.value)}>
                {option.label}
              </button>
            </li>
          ))}
        </ul>,
        document.body,
      )}
    </div>
  );
}