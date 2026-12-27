import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AudioLines, Check, ListChecks, MousePointerClick, Paperclip, Phone, Plus, Target, X } from "lucide-react";
import { approvalModeFor } from "../../shared/approval-mode";
import {
  approvalModeOptions,
  approvalModeOptionsFor,
  approvalModeSelectionRequiresLocalDesktop,
  shownApprovalMode,
  simpleApprovalName,
} from "@/lib/approval-mode-options";
import { useBackLayer } from "@/hooks/use-back-layer";
import { useAdvancedMode } from "@/lib/interface-mode";
import { CALL_MODES, effectiveCallMode, useCallMode } from "@/lib/call-mode";
import { callCapabilityHelp } from "@/lib/call-capability";
import { listensHere, missingListenKey, speechBridge } from "@/lib/speech";
import { requestCallStart } from "@/lib/call-start-request";
import { useOnCall } from "@/lib/call";
import { isLiveCallRunning, useLiveMedia } from "@/lib/live-call-media";
import { useStoreSelector } from "@/state/store-select";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { liveLineHeldElsewhere } from "./LiveCallBar";
import { useMenuMotion } from "./MenuMotion";
import { returnMenuFocus, useMenuPress } from "./menu-press";
import { nextMenuIndex, SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import type { ApprovalChoice } from "./thread-approval";
import { SIMPLE_CONTROL } from "./composer-simple";
import { KeyHint } from "./ShortcutHint";
import { SHOW_AND_TELL_KEYS, ShowAndTellHint, useShowAndTell } from "./ShowAndTell";

/** Finish together (Work until done for one bot), shown while it is on: its name and a × that turns it off. */
export function GoalToggle({ onToggle, solo = false }: { on: boolean; onToggle: () => void; solo?: boolean }) {
  const off = t(solo ? "composer.goal.offSolo" : "composer.goal.off");
  return (
    <button
      type="button"
      data-goal-chip
      aria-label={off}
      title={off}
      onClick={onToggle}
      className="flex h-7 items-center gap-1 whitespace-nowrap rounded-full border border-accent/35 bg-accent/10 px-2.5 text-[13px] text-accent transition-colors hover:bg-accent/15"
    >
      {t(solo ? "composer.goal.soloAria" : "composer.goal.aria")}
      <X size={12} aria-hidden="true" />
    </button>
  );
}

const check = <Check size={16} className="shrink-0 text-accent" aria-hidden="true" />;

/** The thread's approval level, the same choices the Advanced composer's shield offers: the level shown and its menu.
 * Simple mode names the levels as the bot panel does. */
function approvalMenu(choice: ApprovalChoice, simple: boolean) {
  const trusted = choice.trustedModesAvailable ?? true;
  const mode = shownApprovalMode(choice.driverKind, approvalModeFor({ approvalMode: choice.approvalMode, autoApprove: choice.autoApprove }));
  const all = approvalModeOptions();
  const shown = approvalModeOptionsFor(choice.driverKind).find((option) => option.mode === mode)
    ?? all.find((option) => option.mode === mode)
    ?? all[0];
  const name = (option: typeof shown) => simple ? simpleApprovalName(option.mode, choice.driverKind) : option.label;
  const current = simple ? { ...shown, label: name(shown), chip: name(shown) } : shown;
  const localOnly = approvalModeSelectionRequiresLocalDesktop(mode, trusted);
  return {
    current,
    note: localOnly ? t("approvalMode.customLocalOnlyDot") : choice.busy ? t("approvalMode.whileWorking") : undefined,
    items: [
      ...approvalModeOptionsFor(choice.driverKind, trusted).map((option): SidebarMenuItem => {
        const Icon = option.Icon;
        return {
          key: `approval:${option.mode}`,
          label: name(option),
          note: option.description,
          icon: <Icon size={16} />,
          active: option.mode === mode,
          trailing: option.mode === mode ? check : undefined,
          disabled: localOnly,
          onSelect: () => choice.onSelect(option.mode),
        };
      }),
      ...(choice.onManageCommandAllowlist ? [{
        key: "approval:allowlist",
        separatorBefore: true,
        label: t("commandAllowlist.title"),
        icon: <ListChecks size={16} />,
        onSelect: choice.onManageCommandAllowlist,
      } satisfies SidebarMenuItem] : []),
    ],
  };
}

export function simpleApprovalLabel(choice: ApprovalChoice): string {
  return approvalMenu(choice, true).current.label;
}

function approvalItem(name: string, choice: ApprovalChoice, simple: boolean): SidebarMenuItem {
  const { current, note, items } = approvalMenu(choice, simple);
  const CurrentIcon = current.Icon;
  return {
    key: "approval",
    separatorBefore: true,
    label: t("botSettings.simple.beforeActs", { name }),
    subtitle: current.label,
    note,
    icon: <CurrentIcon size={16} />,
    onSelect: () => {},
    submenu: items,
  };
}

/** The thread's approval level as a small pill that opens its choices: in the composer while it is not the bot's own
 * level, and on the bot panel's Details. */
export function ApprovalChip({ choice, quiet = false }: { choice: ApprovalChoice; quiet?: boolean }) {
  const { current, note, items } = approvalMenu(choice, !useAdvancedMode());
  const CurrentIcon = current.Icon;
  return (
    <SidebarPopoverMenu
      items={items}
      ariaLabel={t("approvalMode.triggerAria", { mode: current.label, provider: choice.providerName })}
      triggerClassName="flex shrink-0 rounded-full"
      triggerTitle={note ? `${current.label} · ${note}` : current.label}
      renderTrigger={({ open }) => (
        <span
          data-approval-chip={current.mode}
          className={cn(
            "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[13px] transition-colors",
            open ? "bg-ink/[0.11] text-ink" : quiet ? "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink" : "bg-ink/[0.06] text-ink-secondary hover:bg-ink/[0.11] hover:text-ink",
          )}
        >
          <CurrentIcon size={14} aria-hidden="true" />
          {current.chip}
        </span>
      )}
    />
  );
}

/**
 * The composer's round +: attach files, Work until done (Finish together in a group) and, on this Mac's own app, Show
 * and tell for the conversation's bot. A phone's + and
 * Advanced mode's also hold the thread's approval level, the call mode and where the bot works.
 * With attaching the only choice, the + opens the file picker.
 */
export function ComposerPlusMenu({ onAttach, goal, showAndTellBotId, approval, callBotId, extraItems = [], circle = false, quiet = false }: {
  onAttach: () => void;
  /** The bot Show and tell points for: one bot's own conversation, never a room's. */
  showAndTellBotId?: string;
  /** Entries a phone composer moves here from its hidden buttons, such as where the bot works. */
  extraItems?: SidebarMenuItem[];
  /** The phone dock: a round button of its own beside the field, not a small chip inside it. */
  circle?: boolean;
  /** Advanced mode's footer: a bare + that opens the full menu, submenus included. */
  quiet?: boolean;
  goal?: { on: boolean; onToggle: () => void; solo?: boolean };
  approval?: { name: string; choice: ApprovalChoice };
  /** The bot whose call button the call mode starts, as that button's own mode menu did. */
  callBotId?: string;
}) {
  const { capabilities, ready } = useDesktopCapabilities();
  const config = useStoreSelector((state) => state.config);
  const liveCall = useStoreSelector((state) => state.liveCall);
  const storedMode = useCallMode();
  const onCall = useOnCall();
  const media = useLiveMedia();
  const turnsCanRun = !ready || capabilities.dictation.available;
  const callMode = effectiveCallMode(storedMode, { turnsCanRun, canLive: true });
  const turnsHelp = !ready || listensHere(capabilities, config) ? null : callCapabilityHelp(capabilities, Boolean(speechBridge(config)?.speechStart), missingListenKey(capabilities, config));
  // As the call button, which hides while Live is the mode and its line is held on another device.
  const lineHeldElsewhere = callMode === "live" && liveLineHeldElsewhere(media, liveCall);
  const calling = callBotId !== undefined && (onCall === callBotId || isLiveCallRunning(media.phase) || lineHeldElsewhere);
  const simple = !useAdvancedMode();
  const showAndTell = useShowAndTell(showAndTellBotId);
  const items: SidebarMenuItem[] = [
    { key: "attach", label: t("composer.attachFiles"), icon: <Paperclip size={16} />, onSelect: onAttach },
    ...(goal ? [{
      key: "goal",
      label: t(goal.solo ? "composer.goal.soloAria" : "composer.goal.aria"),
      icon: <Target size={16} />,
      active: goal.on,
      trailing: goal.on ? check : undefined,
      onSelect: goal.onToggle,
    } satisfies SidebarMenuItem] : []),
    ...(showAndTell ? [{
      key: "show-and-tell",
      label: t("composer.showAndTell"),
      icon: <MousePointerClick size={16} />,
      active: showAndTell.on,
      // The keys to hold, so the gesture is learned where it is turned on.
      trailing: <span className="flex items-center gap-2"><KeyHint keys={SHOW_AND_TELL_KEYS} />{showAndTell.on ? check : null}</span>,
      onSelect: showAndTell.select,
    } satisfies SidebarMenuItem] : []),
    ...extraItems,
    ...(approval ? [approvalItem(approval.name, approval.choice, simple)] : []),
    ...(callBotId === undefined ? [] : CALL_MODES.map((entry, index): SidebarMenuItem => {
      const unavailable = entry.id === "turns" ? turnsHelp : null;
      return {
        key: `call:${entry.id}`,
        heading: index === 0 ? t("call.mode.menu") : undefined,
        separatorBefore: index === 0,
        label: t(entry.label),
        // Only a reason it can't be used: the modes' long hints would make the + menu a page.
        note: unavailable ? `${unavailable.label}. ${unavailable.reason}` : undefined,
        icon: entry.id === "live" ? <Phone size={16} /> : <AudioLines size={16} />,
        trailing: callMode === entry.id ? check : undefined,
        disabled: calling || (Boolean(unavailable) && !turnsCanRun),
        onSelect: () => requestCallStart(callBotId, entry.id),
      };
    })),
  ];
  const trigger = (open: boolean) => quiet ? (
    <span
      data-composer-plus
      className={cn(
        "flex size-8 items-center justify-center rounded-full bg-ink/[0.06] text-ink-secondary transition-colors hover:bg-ink/[0.1] hover:text-ink aria-expanded:text-ink touch:size-10 motion-reduce:transition-none",
        open && "bg-control text-ink",
      )}
    >
      <Plus size={16} aria-hidden="true" />
    </span>
  ) : circle ? (
    <span
      data-composer-plus
      className={cn(
        "flex size-11 items-center justify-center rounded-full bg-composer text-ink ring-1 ring-composer-ring transition-colors",
        // An ink tint, not a fill token: in some skins the control fill is the composer's own colour.
        open ? "bg-ink/[0.12]" : "bg-ink/[0.05] hover:bg-ink/[0.1]",
      )}
    >
      <Plus size={22} aria-hidden="true" />
    </span>
  ) : (
    <span data-composer-plus className={cn("flex items-center justify-center transition-colors", SIMPLE_CONTROL, open && "bg-ink/[0.09] text-ink")}>
      <Plus size={16} aria-hidden="true" />
    </span>
  );
  if (!circle && items.length === 1) {
    return (
      <button type="button" onClick={onAttach} aria-label={t("composer.attachFiles")} title={t("composer.attachFiles")} className="flex shrink-0 rounded-full">
        {trigger(false)}
      </button>
    );
  }
  const menu = !circle && !quiet ? <ComposerMenu items={items} renderTrigger={trigger} /> : (
    <SidebarPopoverMenu
      items={items}
      ariaLabel={t("common.add")}
      triggerTitle={t("common.add")}
      triggerClassName="flex shrink-0 rounded-full"
      renderTrigger={({ open }) => trigger(open)}
    />
  );
  return showAndTell?.hint ? <span className="relative flex shrink-0">{menu}<ShowAndTellHint /></span> : menu;
}

/** The composer's own + menu: a short list just above the +, in the app's large menu style. Escape or a click
 * elsewhere closes it and hands focus back to the +. */
function ComposerMenu({ items, renderTrigger }: { items: SidebarMenuItem[]; renderTrigger: (open: boolean) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const motion = useMenuMotion(open);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  // The mouse opens it on the press; a tap, Enter and Space on the click. A key press lands on the first row.
  const press = useMenuPress((how) => {
    const opening = !open;
    setOpen(opening);
    if (opening && how === "keyboard") requestAnimationFrame(() => rows()[0]?.focus());
  });
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) returnMenuFocus(triggerRef.current, press.last.current, menuRef.current);
  };
  useBackLayer(open ? 1 : 0, () => close(true));
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const rows = () => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const list = rows();
    const next = nextMenuIndex(event.key, list.indexOf(document.activeElement as HTMLButtonElement), list.length);
    if (next === null) return;
    event.preventDefault();
    list[next]?.focus();
  };
  return (
    <div ref={rootRef} className="relative flex shrink-0" onKeyDown={open ? onKeyDown : undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("common.add")}
        title={t("common.add")}
        {...press.triggerProps}
        className="flex shrink-0 rounded-full"
      >
        {renderTrigger(open)}
      </button>
      {motion.shown && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu" data-look="menu"
          aria-label={t("common.add")}
          data-composer-menu
          {...motion.exitProps}
          className={cn(
            "popover-surface absolute bottom-full start-0 z-40 mb-2 w-max min-w-[200px] max-w-[280px] origin-bottom-left rtl:origin-bottom-right rounded-[12px] border-[0.5px] border-ink/10 bg-menu p-1",
            motion.className,
          )}
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              data-menu-key={item.key}
              disabled={item.disabled}
              onClick={() => {
                close(false);
                item.onSelect();
              }}
              className="flex h-8 w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-[14px] leading-5 text-ink hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none disabled:opacity-50"
            >
              <span className={cn("flex size-4 shrink-0 items-center justify-center [&_svg]:size-4", item.active ? "text-accent" : "text-ink-secondary")} aria-hidden="true">{item.icon}</span>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.trailing}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
