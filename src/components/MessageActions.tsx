import { Children, createContext, use, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Ellipsis, Reply } from "lucide-react";
import { CopyFeedbackIcon } from "./CopyFeedbackIcon";
import { popoverClosesOnKey, usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { COPY_FEEDBACK_MS, useCopyFeedback, type CopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { MENU_ITEM, MENU_SHEET } from "./menu-recipe";
import { StreamingReplyContext } from "@/state/live-reply";

export const ACTION_ICON = { size: 17, strokeWidth: 1.5 } as const;

export const messageActionClass =
  "inline-flex size-7 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-ink/10 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent";

export type MessageMenuItem = {
  key: string;
  icon: ReactNode;
  label: string;
  /** A copy returns copyText's promise: the row shows the result after the menu closes. */
  onSelect: () => unknown;
  title?: string;
  disabled?: boolean;
  /** Offered only while the chat's turn is not running. */
  idleOnly?: boolean;
  /** Greyed out while the chat's turn is running. */
  disabledWhileBusy?: boolean;
  /** A developer's row: offered in Advanced only. */
  developer?: boolean;
};

/** Whether the chat's turn is running, apart from the row values every message reads: a turn starting or ending
 * re-renders only the few rows that show it, not every message. */
export const ChatBusyContext = createContext(false);

export const MESSAGE_ROW = "data-message-row";

export const INTERACTIVE = "a, button, input, textarea, select, summary, label, [role=button], [contenteditable=true]";
const OWN_MENU_MEDIA = "img, video, audio";
const LONG_PRESS_MS = 450;
const MENU_VIEW_MARGIN = 8;

/** Pixel floor a downward menu must stay above: the closest composer dock, else the window. */
export function menuViewFloor(from: Element | null, viewportHeight?: number): number {
  const view = viewportHeight ?? (typeof window !== "undefined" ? window.innerHeight : 0);
  const box = from?.closest("[data-glass-frame]")?.querySelector(".chat-column-dock")?.getBoundingClientRect();
  const floor = box && box.height > 0 ? Math.min(box.top, view) : view;
  return floor - MENU_VIEW_MARGIN;
}

export function menuOpensAbove(downFrom: number, upFrom: number, height: number, floor: number, ceiling = MENU_VIEW_MARGIN): boolean {
  return downFrom + height > floor && upFrom - height > ceiling;
}

function focusVisible(target: EventTarget | null): boolean {
  try {
    return target instanceof Element && target.matches(":focus-visible");
  } catch {
    return false;
  }
}

/** The left and right edges the menu can be seen between: the window, cut to the nearest ancestor that clips sideways. */
export function menuRoom(from: Element | null): { left: number; right: number } {
  for (let node = from?.parentElement; node; node = node.parentElement) {
    if (!["hidden", "clip", "auto", "scroll"].includes(getComputedStyle(node).overflowX)) continue;
    const box = node.getBoundingClientRect();
    return { left: Math.max(0, box.left), right: Math.min(window.innerWidth, box.right) };
  }
  return { left: 0, right: window.innerWidth };
}

export function MessageActions({
  side,
  forceOpen = false,
  className,
  menu: everyItem = [],
  contextItems = [],
  time,
  children,
}: {
  side: "user" | "bot";
  forceOpen?: boolean;
  className?: string;
  menu?: MessageMenuItem[];
  /** Added before `menu` when a right-click on the bubble opens it, for the actions that are inline buttons otherwise. */
  contextItems?: MessageMenuItem[];
  /** When the message was sent, for touch screens: they have no hover to show it beside the bubble. */
  time?: string;
  children?: ReactNode;
}) {
  const advanced = useAdvancedMode();
  const items = advanced ? everyItem : everyItem.filter((item) => !item.developer);
  const rootRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLElement | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [pointAt, setPointAt] = useState<{ x: number; y: number; clientX: number; clientY: number } | null>(null);
  const offered = pointAt ? [...contextItems, ...items] : items;
  // use() may run conditionally: a closed menu has no reason to follow the turn.
  const busy = menuOpen && offered.some((item) => item.idleOnly || item.disabledWhileBusy) ? use(ChatBusyContext) : false;
  const menu = busy ? offered.filter((item) => !item.idleOnly).map((item) => (item.disabledWhileBusy ? { ...item, disabled: true } : item)) : offered;
  const [hovered, setHovered] = useState(false);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [tapped, setTapped] = useState(false);
  const [menuAbove, setMenuAbove] = useState(false);
  const [menuFlipped, setMenuFlipped] = useState(false);
  const mirrored = side === "user";
  const streaming = use(StreamingReplyContext);
  const [copyFeedback, setCopyFeedback] = useState<{ state: Exclude<CopyFeedback, "idle"> } | null>(null);
  const copyLabel = copyFeedback && t(copyFeedback.state === "copied" ? "chat.copyMessageDone" : "chat.copyMessageFailed");
  useEffect(() => {
    if (!copyFeedback) return;
    const timer = setTimeout(() => setCopyFeedback(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copyFeedback]);
  const shown = !streaming && (forceOpen || menuOpen || hovered || keyboardFocus || tapped || Boolean(copyFeedback));
  // The buttons mount on the row's first hover, focus, tap or right-click; until then the "more" button is the way in.
  const [armed, setArmed] = useState(false);
  if (!armed && (shown || forceOpen)) setArmed(true);
  const drawn = armed || items.length === 0;
  const armedRef = useRef(drawn);
  armedRef.current = drawn;
  const handOff = useRef(false);
  const canPointRef = useRef(false);
  canPointRef.current = !streaming && items.length + contextItems.length > 0;

  useEffect(() => {
    const row = rootRef.current?.closest<HTMLElement>(`[${MESSAGE_ROW}]`) ?? rootRef.current;
    rowRef.current = row;
    if (!row) return;
    let press: { x: number; y: number; at: number; timer: ReturnType<typeof setTimeout> } | null = null;
    const enter = (event: PointerEvent) => { if (event.pointerType !== "touch") setHovered(true); };
    const leave = (event: PointerEvent) => { if (event.pointerType !== "touch") setHovered(false); };
    const focusIn = (event: FocusEvent) => {
      if (!armedRef.current) {
        // Tab from above lands on "more" before the buttons ahead of it exist: focus goes on to the first of them.
        const from = event.relatedTarget;
        handOff.current = event.target === moreRef.current && !(from instanceof Node && rootRef.current && rootRef.current.compareDocumentPosition(from) & Node.DOCUMENT_POSITION_FOLLOWING);
        setArmed(true);
      }
      setKeyboardFocus(focusVisible(event.target));
    };
    const focusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
      setKeyboardFocus(false);
    };
    const inside = (target: EventTarget | null) => target instanceof Element && Boolean(rootRef.current?.contains(target));
    const down = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || inside(event.target)) return;
      if (press) clearTimeout(press.timer);
      press = { x: event.clientX, y: event.clientY, at: Date.now(), timer: setTimeout(() => setTapped(true), LONG_PRESS_MS) };
    };
    const move = (event: PointerEvent) => {
      if (!press || event.pointerType !== "touch") return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
        clearTimeout(press.timer);
        press = null;
      }
    };
    const cancel = () => {
      if (press) clearTimeout(press.timer);
      press = null;
    };
    const up = (event: PointerEvent) => {
      if (!press || event.pointerType !== "touch") return;
      clearTimeout(press.timer);
      const quick = Date.now() - press.at < LONG_PRESS_MS;
      press = null;
      if (!quick || (event.target instanceof Element && event.target.closest(INTERACTIVE))) return;
      if (window.getSelection()?.toString()) return;
      setTapped((value) => !value);
    };
    const context = (event: MouseEvent) => {
      if (!canPointRef.current || (event as Partial<PointerEvent>).pointerType === "touch") return;
      const target = event.target;
      if (!(target instanceof Element) || !target.closest("[data-chat-bubble]") || target.closest(INTERACTIVE) || target.closest(OWN_MENU_MEDIA)) return;
      if (window.getSelection()?.toString().trim()) return;
      const box = rootRef.current?.getBoundingClientRect();
      if (!box) return;
      event.preventDefault();
      setPointAt({ x: event.clientX - box.left, y: event.clientY - box.top, clientX: event.clientX, clientY: event.clientY });
      setMenuOpen(true);
    };
    row.addEventListener("pointerenter", enter);
    row.addEventListener("pointerleave", leave);
    row.addEventListener("focusin", focusIn);
    row.addEventListener("focusout", focusOut);
    row.addEventListener("pointerdown", down);
    row.addEventListener("pointermove", move);
    row.addEventListener("pointerup", up);
    row.addEventListener("pointercancel", cancel);
    row.addEventListener("contextmenu", context);
    return () => {
      if (press) clearTimeout(press.timer);
      row.removeEventListener("pointerenter", enter);
      row.removeEventListener("pointerleave", leave);
      row.removeEventListener("focusin", focusIn);
      row.removeEventListener("focusout", focusOut);
      row.removeEventListener("pointerdown", down);
      row.removeEventListener("pointermove", move);
      row.removeEventListener("pointerup", up);
      row.removeEventListener("pointercancel", cancel);
      row.removeEventListener("contextmenu", context);
    };
  }, []);

  useLayoutEffect(() => {
    if (!drawn || !handOff.current) return;
    handOff.current = false;
    rootRef.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
  }, [drawn]);

  usePopoverDismiss(tapped && !menuOpen, rowRef, () => setTapped(false), { layer: false });
  usePopoverDismiss(menuOpen, rootRef, () => {
    setMenuOpen(false);
    if (rootRef.current?.contains(document.activeElement)) moreRef.current?.focus();
  });

  useLayoutEffect(() => {
    if (!menuOpen) return;
    const menuBox = menuRef.current?.getBoundingClientRect();
    const floor = menuViewFloor(rootRef.current, window.innerHeight);
    if (pointAt && menuBox) {
      setMenuAbove(menuOpensAbove(pointAt.clientY, pointAt.clientY, menuBox.height, floor));
      const room = menuRoom(rootRef.current);
      setMenuFlipped(pointAt.clientX + menuBox.width > room.right - 8 && pointAt.clientX - menuBox.width >= room.left + 8);
      menuRef.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
      return;
    }
    const more = moreRef.current?.getBoundingClientRect();
    if (menuBox && more) setMenuAbove(menuOpensAbove(more.bottom + 4, more.top - 4, menuBox.height, floor));
    const rowBox = rootRef.current?.getBoundingClientRect();
    if (menuBox && rowBox) {
      const rtl = getComputedStyle(rootRef.current!).direction === "rtl";
      const room = menuRoom(rootRef.current);
      const fitsRight = rowBox.left + menuBox.width <= room.right - 8;
      const fitsLeft = rowBox.right - menuBox.width >= room.left + 8;
      const fitsStart = rtl ? fitsLeft : fitsRight;
      const fitsEnd = rtl ? fitsRight : fitsLeft;
      setMenuFlipped(mirrored ? !fitsEnd && fitsStart : !fitsStart && fitsEnd);
    }
    menuRef.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
  }, [menuOpen, pointAt]);

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    if (next === null || !items.length) {
      if (event.key === "Tab") setMenuOpen(false);
      return;
    }
    event.preventDefault();
    items[(next + items.length) % items.length]?.focus();
  };

  return (
    <div
      ref={rootRef}
      className={cn(
        "relative flex items-center gap-0.5 self-end pb-1.5 transition-opacity duration-150 motion-reduce:transition-none empty:hidden max-md:absolute max-md:bottom-0.5 max-md:rounded-full max-md:bg-composer max-md:p-0.5 max-md:ring-[0.5px] max-md:ring-ink/10 max-md:shadow-(--shadow-float) touch:absolute touch:bottom-0.5 touch:rounded-full touch:bg-composer touch:p-0.5 touch:ring-[0.5px] touch:ring-ink/10 touch:shadow-(--shadow-float)",
        mirrored ? "flex-row-reverse max-md:start-0 touch:start-0" : "max-md:end-0 touch:end-0",
        shown ? "z-20 opacity-100" : "pointer-events-none opacity-0",
        className,
      )}
      data-testid="message-actions" data-message-actions=""
      inert={streaming || undefined}
      data-shown={shown ? "true" : undefined}
      data-force-open={!streaming && forceOpen ? "true" : undefined}
      onKeyDown={(event) => {
        if (menuOpen || forceOpen || !popoverClosesOnKey(event.nativeEvent) || !keyboardFocus) return;
        event.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur();
      }}
    >
      {time && <span className="hidden select-none whitespace-nowrap px-2 text-[13px] leading-5 tabular-nums text-ink-tertiary touch:inline">{time}</span>}
      {drawn ? children : Children.toArray(children).map((_, index) => <span key={index} aria-hidden="true" className="size-7 shrink-0" />)}
      {items.length > 0 && (
        <button
          ref={moreRef}
          type="button"
          onClick={() => {
            setPointAt(null);
            setMenuOpen((value) => !value);
          }}
          aria-label={t("chat.messageActions")}
          title={copyLabel ?? t("chat.messageActions")}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          className={cn(messageActionClass, menuOpen && "bg-ink/10 text-ink")}
        >
          {copyFeedback ? <CopyFeedbackIcon state={copyFeedback.state} {...ACTION_ICON} /> : drawn && <Ellipsis {...ACTION_ICON} aria-hidden="true" />}
        </button>
      )}
      {copyLabel && <span role="status" className="sr-only">{copyLabel}</span>}
      {menuOpen && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu" data-look="menu"
          aria-label={t("chat.messageActions")}
          onKeyDown={moveFocus}
          style={pointAt ? { left: pointAt.x, top: pointAt.y, translate: `${menuFlipped ? "-100%" : "0"} ${menuAbove ? "-100%" : "0"}` } : undefined}
          className={cn(
            "absolute z-40 min-w-52 max-w-[calc(100vw-2rem)] overflow-hidden", MENU_SHEET,
            !pointAt && (menuAbove ? "bottom-full mb-1" : "top-full mt-1"),
            !pointAt && (mirrored !== menuFlipped ? "end-0" : "start-0"),
          )}
        >
          {menu.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              title={item.title}
              onClick={() => {
                const done = item.onSelect();
                if (done instanceof Promise) void done.then((result) => {
                  if (result === "copied" || result === "failed") setCopyFeedback({ state: result });
                });
                setMenuOpen(false);
                moreRef.current?.focus();
              }}
              className={cn(MENU_ITEM, "text-start text-ink hover:bg-menu-hover focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60")}
            >
              <span className="flex size-4 shrink-0 items-center justify-center text-ink-secondary [&>svg]:size-4" aria-hidden="true">{item.icon}</span>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ReplyAction({ onReply }: { onReply: () => void }) {
  return (
    <button type="button" onClick={onReply} aria-label={t("chat.replyToMessage")} title={t("chat.reply")} className={cn(messageActionClass, "in-data-team-layout:touch:hidden")}>
      <Reply {...ACTION_ICON} aria-hidden="true" />
    </button>
  );
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const { state, copy } = useCopyFeedback(text);
  const label = t(state === "copied" ? "chat.copyMessageDone" : state === "failed" ? "chat.copyMessageFailed" : "chat.copyMessage");
  return (
    <button
      onClick={copy}
      aria-label={label}
      title={label}
      className={cn(
        "rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100",
        state !== "idle" && "opacity-100",
        className,
      )}
    >
      <CopyFeedbackIcon state={state} {...ACTION_ICON} />
    </button>
  );
}
