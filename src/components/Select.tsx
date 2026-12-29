import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type Ref, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { isTypeaheadKey, TYPEAHEAD_RESET_MS, typeaheadMatch, typeaheadText, type Typeahead } from "@/lib/menu-keys";
import { TOUCH_SCREEN, useMediaQuery } from "@/lib/use-media-query";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { SettingsLook } from "./SettingsPrimitives";
import { useMenuMotion } from "./MenuMotion";
import { returnMenuFocus, useMenuPress, type MenuPress } from "./menu-press";
import { MENU_GUTTER, MENU_LABEL, MENU_ROW, MENU_SHEET } from "./menu-recipe";

const VARIANTS = {
  field: "rounded-lg border border-hairline/40 bg-inset text-ink",
  pill: "h-8 rounded-full border border-hairline/40 bg-raised/60 font-medium text-ink hover:bg-raised",
  ghost: "h-7 rounded-lg border-[0.5px] [border-color:var(--settings-edge,color-mix(in_srgb,var(--color-ink)_8%,transparent))] bg-transparent text-ink hover:bg-ink/[0.06] [field-sizing:content]",
  quiet: "rounded-md bg-ink/[0.05] text-ink outline-none hover:bg-ink/[0.08] focus-visible:ring-[1.5px] focus-visible:ring-focus",
} as const;

const GHOST = { select: "ps-2.5 pe-[18px] text-[13px]", chevron: "end-1" };

// The 14px chevron draws its stroke ~3.5px inside its box, so the box sits that much nearer the edge than the text's padding.
const SIZES = {
  lg: { select: "py-2.5 ps-3 pe-9 text-[15px]", chevron: "end-2" },
  md: { select: "py-2 ps-3 pe-9 text-[13px]", chevron: "end-2" },
  sm: { select: "py-1.5 ps-2.5 pe-8 text-[13px]", chevron: "end-1.5" },
} as const;

type SelectProps = Omit<ComponentProps<"select">, "size"> & { variant?: keyof typeof VARIANTS; size?: keyof typeof SIZES };

type Look = { box: string; width: string; wrapper: string; chevron: string; chevronSize: number; settings: boolean };

/** The one dropdown. With a mouse or trackpad it opens the app's own menu; on a touch screen, the platform's picker.
 * Either way a real `<select>` holds the value, so `name`, `form`, refs and `onChange` work as on a native one. */
export function Select({ className, variant = "field", size = "md", ...props }: SelectProps) {
  // Settings has one select: the ghost one, 160 to 240 wide, so the selects in a card line up on their left edges.
  const settings = Boolean(useContext(SettingsLook));
  if (settings) variant = "ghost";
  const touch = useMediaQuery(TOUCH_SCREEN);
  const ghost = variant === "ghost";
  const look: Look = {
    box: cn(VARIANTS[variant], ghost ? GHOST.select : SIZES[size].select),
    width: settings ? "w-auto min-w-full max-w-[min(240px,var(--settings-select-width,240px))]" : "w-full",
    wrapper: cn("relative inline-flex min-w-0", settings ? "min-w-[160px] max-w-[240px] [width:var(--settings-select-width,auto)]" : className),
    chevron: cn("pointer-events-none absolute top-1/2 -translate-y-1/2 text-ink-secondary peer-disabled:opacity-50", ghost ? GHOST.chevron : SIZES[size].chevron),
    chevronSize: ghost ? 12 : 14,
    settings,
  };
  return touch || props.multiple ? <NativeSelect look={look} props={props} /> : <MenuSelect look={look} props={props} />;
}

function NativeSelect({ look, props }: { look: Look; props: Omit<SelectProps, "variant" | "size" | "className"> }) {
  return (
    <div data-settings-select={look.settings ? "" : undefined} className={look.wrapper}>
      {/* The platform draws the open list (white by default) while the options inherit the skin's ink, so they get the menu colour. */}
      <select
        {...props} data-look="select"
        className={cn(
          "peer min-w-0 cursor-pointer appearance-none truncate [color-scheme:var(--code-color-scheme)] [&_option]:bg-menu [&_option]:text-ink disabled:cursor-default disabled:opacity-50",
          look.width, look.box,
        )}
      />
      <ChevronDown size={look.chevronSize} aria-hidden className={look.chevron} />
    </div>
  );
}

type Choice = { value: string; label: string; disabled: boolean; group: number; option: HTMLOptionElement };
type Menu = { choices: Choice[]; groups: string[]; selected: number; container: Element; rtl: boolean };

const optionLabel = (option: HTMLOptionElement | undefined) => (option ? option.label || option.textContent || "" : "");
const chosenOption = (select: HTMLSelectElement) => select.options[select.selectedIndex] as HTMLOptionElement | undefined;

/** The options as the platform would list them: hidden ones left out, a disabled group's options disabled. */
function readMenu(select: HTMLSelectElement, trigger: HTMLElement): Menu {
  const groups: HTMLOptGroupElement[] = [];
  const choices = [...select.options].filter((option) => !option.hidden).map((option) => {
    const group = option.parentElement?.tagName === "OPTGROUP" ? option.parentElement as HTMLOptGroupElement : null;
    if (group && !groups.includes(group)) groups.push(group);
    return { value: option.value, label: optionLabel(option), disabled: option.disabled || Boolean(group?.disabled), group: group ? groups.indexOf(group) : -1, option };
  });
  const chosen = chosenOption(select);
  return {
    choices,
    groups: groups.map((group) => group.label),
    selected: choices.findIndex((choice) => choice.option === chosen),
    // A modal <dialog> sits in the top layer and makes the rest of the page inert, so its menus open inside it.
    container: trigger.closest("dialog[open]") ?? document.body,
    rtl: trigger.closest("[dir]")?.getAttribute("dir") === "rtl",
  };
}

function nextEnabled(choices: readonly Choice[], from: number, step: 1 | -1): number {
  for (let index = from + step; index >= 0 && index < choices.length; index += step) if (!choices[index]!.disabled) return index;
  return from;
}

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

const EDGE_MARGIN = 8;
const ANCHOR_GAP = 4;
const MENU_MAX_HEIGHT = 320;
const MENU_MAX_WIDTH = 360;

type Box = { left: number; right: number; top: number; bottom: number };
type Size = { width: number; height: number };

/** Below the trigger on its start edge, or above it when there is more room there; `maxHeight` is the room it has. */
export function dropdownPosition(anchor: Box, menu: Size, viewport: Size, rtl = false): { left: number; top: number; maxHeight: number } {
  const below = viewport.height - EDGE_MARGIN - anchor.bottom - ANCHOR_GAP;
  const above = anchor.top - ANCHOR_GAP - EDGE_MARGIN;
  const down = menu.height <= below || below >= above;
  const room = Math.max(0, Math.min(MENU_MAX_HEIGHT, down ? below : above));
  const top = down ? anchor.bottom + ANCHOR_GAP : anchor.top - ANCHOR_GAP - Math.min(menu.height, room);
  const maxLeft = Math.max(EDGE_MARGIN, viewport.width - menu.width - EDGE_MARGIN);
  const left = Math.min(Math.max(rtl ? anchor.right - menu.width : anchor.left, EDGE_MARGIN), maxLeft);
  return { left, top, maxHeight: room };
}

/** Picking sets the real select's value and fires its events, so callers get the `change` a native pick sends. */
function commit(select: HTMLSelectElement, value: string) {
  if (select.value === value) return;
  select.value = value;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

const HIDDEN = { visibility: "hidden" } as const;
const stop = (event: SyntheticEvent) => event.stopPropagation();

function MenuSelect({ look, props }: { look: Look; props: Omit<SelectProps, "variant" | "size" | "className"> }) {
  const { id, ref, onFocus, ...native } = props;
  const { title, disabled, "aria-label": ariaLabel, "aria-labelledby": labelledBy, "aria-describedby": describedBy, "aria-invalid": invalid } = native;
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const typed = useRef<Typeahead | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [active, setActive] = useState(-1);
  const [placed, setPlaced] = useState(false);
  const [shown, setShown] = useState("");
  const open = menu !== null;
  const motion = useMenuMotion(open);
  const optionId = (index: number) => `${listId}-${index}`;
  const attachSelect = useCallback((node: HTMLSelectElement | null) => {
    selectRef.current = node;
    setRef(ref, node);
  }, [ref]);

  const showChosen = () => {
    const select = selectRef.current;
    if (select) setShown(optionLabel(chosenOption(select)));
  };
  // The select's value changes with React's commit, before this runs; options a caller renders apart from this
  // component change without a render here.
  useLayoutEffect(showChosen);
  useEffect(() => {
    const select = selectRef.current;
    if (!select || typeof MutationObserver !== "function") return;
    const watch = new MutationObserver(showChosen);
    watch.observe(select, { childList: true, subtree: true, characterData: true, attributes: true });
    return () => watch.disconnect();
  }, []);

  const openMenu = (start: "selected" | "first" | "last", key?: string) => {
    const select = selectRef.current, trigger = triggerRef.current;
    if (!select || !trigger || select.disabled) return;
    const next = readMenu(select, trigger);
    const first = nextEnabled(next.choices, -1, 1);
    let at = start === "first" ? first : start === "last" ? nextEnabled(next.choices, next.choices.length, -1) : next.selected;
    if (at < 0 || next.choices[at]?.disabled) at = first;
    typed.current = null;
    if (key) {
      typed.current = typeaheadText(null, key, Date.now());
      at = typeaheadMatch(next.choices.map((choice) => (choice.disabled ? "" : choice.label)), at, key) ?? at;
    }
    setMenu(next);
    setActive(at);
    setPlaced(false);
  };

  const close = (how: MenuPress | null) => {
    const hadFocus = Boolean(listRef.current?.contains(document.activeElement));
    setMenu(null);
    if (how && hadFocus) returnMenuFocus(triggerRef.current, how);
  };

  const pick = (index: number, how: MenuPress) => {
    const choice = menu?.choices[index];
    const select = selectRef.current;
    if (!choice || choice.disabled || !select) return;
    close(how);
    commit(select, choice.value);
    showChosen();
    // A controlled select whose owner kept its value is set back after this event.
    queueMicrotask(showChosen);
  };

  const press = useMenuPress((how) => (open ? close(how) : openMenu("selected")), { focusesMenu: true, open });
  const inside = useRef({ contains: (target: unknown) => target instanceof Node && Boolean(triggerRef.current?.contains(target) || listRef.current?.contains(target)) });
  usePopoverDismiss(open, inside, () => close("pointer"));

  useLayoutEffect(() => {
    const list = listRef.current, trigger = triggerRef.current;
    if (!open || !list || !trigger) return;
    const rtl = menu.rtl;
    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      list.style.minWidth = `${anchor.width}px`;
      list.style.maxWidth = `${Math.max(anchor.width, Math.min(MENU_MAX_WIDTH, viewport.width - 2 * EDGE_MARGIN))}px`;
      list.style.maxHeight = `${MENU_MAX_HEIGHT}px`;
      if (!list.style.left) Object.assign(list.style, { left: "0px", top: "0px" });
      const box = list.getBoundingClientRect();
      // The menu is fixed, but a transformed ancestor (an animating dialog) moves where its 0,0 is.
      const originLeft = box.left - (parseFloat(list.style.left) || 0);
      const originTop = box.top - (parseFloat(list.style.top) || 0);
      const at = dropdownPosition(anchor, { width: list.offsetWidth, height: list.offsetHeight }, viewport, rtl);
      list.style.left = `${at.left - originLeft}px`;
      list.style.top = `${at.top - originTop}px`;
      list.style.maxHeight = `${at.maxHeight}px`;
    };
    place();
    setPlaced(true);
    // Only a scroll that moves the button: a transcript streaming beside it leaves the menu where it is.
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(trigger)) close(null);
    };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  // The list is drawn hidden until placement, and a hidden element cannot take focus in Chromium: focus it once it is
  // visible, so Escape, Tab and the arrows are the menu's before any dialog around it.
  useLayoutEffect(() => {
    if (open && placed) listRef.current?.focus({ preventScroll: true });
  }, [open, placed]);

  useLayoutEffect(() => {
    if (open && placed && active >= 0) document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" });
  }, [open, placed, active]);

  const onTriggerKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (open || event.ctrlKey || event.metaKey) return;
    const start = event.key === "Home" ? "first" : event.key === "End" ? "last" : event.key === "ArrowDown" || event.key === "ArrowUp" ? "selected" : null;
    if (start) openMenu(start);
    else if (isTypeaheadKey(event)) openMenu("selected", event.key);
    else return;
    event.preventDefault();
  };

  const onListKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // The menu is a portal: a key here must not reach the components around the trigger, as it would through React.
    event.stopPropagation();
    if (!menu || event.nativeEvent.isComposing) return;
    const { choices } = menu;
    const typing = typed.current !== null && Date.now() - typed.current.at < TYPEAHEAD_RESET_MS;
    let next: number | null = null;
    if (event.key === "ArrowDown" && !event.altKey) next = nextEnabled(choices, active, 1);
    else if (event.key === "ArrowUp" && !event.altKey) next = nextEnabled(choices, active, -1);
    else if (event.key === "Home") next = nextEnabled(choices, -1, 1);
    else if (event.key === "End") next = nextEnabled(choices, choices.length, -1);
    else if (event.key === "Enter" || (event.key === " " && !typing) || (event.key === "ArrowUp" && event.altKey)) pick(active, "keyboard");
    else if (event.key === "Escape" || event.key === "Tab") close("keyboard");
    else if (isTypeaheadKey(event) || event.key === " ") {
      typed.current = typeaheadText(typed.current, event.key, Date.now());
      next = typeaheadMatch(choices.map((choice) => (choice.disabled ? "" : choice.label)), active, typed.current.text);
    } else return;
    event.preventDefault();
    if (next !== null && next >= 0) setActive(next);
  };

  const onListBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const to = event.relatedTarget;
    if (to instanceof Node && event.currentTarget.contains(to)) return;
    // Focus left for another control, or the window lost it: then the trigger has it when the window comes back.
    if (to) setMenu(null);
    else close("pointer");
  };

  const rows = (from: number, to: number) => menu!.choices.slice(from, to).map((choice, offset) => {
    const index = from + offset;
    const current = index === active;
    return (
      <div key={index} id={optionId(index)} role="option" aria-selected={index === menu!.selected} aria-disabled={choice.disabled || undefined}
        data-value={choice.value} data-active={current ? "" : undefined}
        className={cn(MENU_ROW, "h-auto min-h-[30px] cursor-default py-1", current && "bg-ink/[0.06]", choice.disabled && "opacity-50 hover:bg-transparent")}
        onMouseMove={() => { if (!choice.disabled && !current) setActive(index); }}
        onClick={() => pick(index, "pointer")}>
        <span className={MENU_GUTTER}>{index === menu!.selected && <Check size={14} aria-hidden />}</span>
        <span className="min-w-0 flex-1 break-words">{choice.label}</span>
      </div>
    );
  });

  const sections = () => {
    const out = [];
    const choices = menu!.choices;
    for (let from = 0; from < choices.length;) {
      const group = choices[from]!.group;
      let to = from + 1;
      while (to < choices.length && choices[to]!.group === group) to++;
      if (group < 0) out.push(...rows(from, to));
      else {
        const heading = `${listId}-group-${from}`;
        out.push(
          <div key={heading} role="group" aria-labelledby={heading} className="flex flex-col gap-1">
            <div id={heading} role="presentation" className={MENU_LABEL}>{menu!.groups[group]}</div>
            {rows(from, to)}
          </div>,
        );
      }
      from = to;
    }
    return out;
  };

  return (
    <div data-settings-select={look.settings ? "" : undefined} className={look.wrapper}>
      <button ref={triggerRef} type="button" role="combobox" id={id} title={title} disabled={disabled}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-label={ariaLabel} aria-labelledby={labelledBy} aria-describedby={describedBy} aria-invalid={invalid}
        data-look="select" data-select-trigger=""
        className={cn("peer absolute inset-0 flex min-w-0 cursor-pointer items-center text-start disabled:cursor-default disabled:opacity-50", look.box)}
        {...press.triggerProps} onKeyDown={onTriggerKey}>
        <span className="min-w-0 flex-1 truncate">{shown}</span>
      </button>
      <select
        {...native}
        ref={attachSelect}
        aria-hidden tabIndex={-1} data-select-native=""
        onFocus={(event) => {
          triggerRef.current?.focus({ preventScroll: true });
          onFocus?.(event);
        }}
        className={cn("pointer-events-none min-w-0 appearance-none truncate opacity-0", look.width, look.box)}
      />
      <ChevronDown size={look.chevronSize} aria-hidden className={look.chevron} />
      {motion.shown && menu && createPortal(
        <div ref={listRef} id={listId} role="listbox" tabIndex={-1} dir={menu.rtl ? "rtl" : "ltr"}
          aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : labelledBy}
          aria-activedescendant={active >= 0 ? optionId(active) : undefined} data-select-menu="" data-native-view-overlay=""
          style={placed ? undefined : HIDDEN}
          className={cn("fixed z-[100] overflow-y-auto overscroll-contain outline-none", MENU_SHEET, placed && motion.className)}
          onKeyDown={onListKey} onBlur={onListBlur} onPointerDown={stop} onMouseDown={stop} onClick={stop}>
          {sections()}
        </div>,
        menu.container,
      )}
    </div>
  );
}
