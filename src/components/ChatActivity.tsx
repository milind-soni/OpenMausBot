import { useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { History, List } from "lucide-react";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { MENU_ITEM_SEPARATOR, MENU_ROW, MENU_SHEET } from "./menu-recipe";
import { cn } from "@/lib/cn";
import { Switch } from "./SettingsPrimitives";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import type { Message } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";

/** Advanced mode's "Chat activity": whether routine updates and finished tool entries show in the chat, kept on this device. */
export interface ChatActivity {
  routines: boolean;
  tools: boolean;
  toggleRoutines(): void;
  toggleTools(): void;
}

function useVisibility(key: string) {
  const [visible, setVisible] = useState(() => {
    try { return localStorage.getItem(key) !== "hide"; }
    catch { return true; }
  });
  const toggle = () => {
    setVisible(!visible);
    try { localStorage.setItem(key, visible ? "hide" : "show"); }
    catch { /* Keep the preference for this visit. */ }
  };
  return [visible, toggle] as const;
}

export function useChatActivity(): ChatActivity {
  const [routines, toggleRoutines] = useVisibility("omb-advanced-chat-automation");
  const [tools, toggleTools] = useVisibility("omb-advanced-chat-tools");
  // One object per pair of choices, so the chat's filtered list changes only when a switch does.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- each toggle is fresh exactly when its value changes
  return useMemo(() => ({ routines, tools, toggleRoutines, toggleTools }), [routines, tools]);
}

/** The messages the chat draws: everything outside Advanced mode; there, without what the person hid. Anything that
 * still needs the person (a pending approval, a waiting or failed run) always stays. */
export function chatActivityMessages(messages: Message[], advanced: boolean, activity: ChatActivity, pinnedMessageId?: string): Message[] {
  if (!advanced || (activity.routines && activity.tools)) return messages;
  return messages.filter((message) => {
    if (message.role !== "bot" || message.id === pinnedMessageId) return true;
    const approval = message.kind === "options" && message.card?.requestId && message.card.tool ? message.card : undefined;
    if (approval && !approval.answered && !approval.dismissed && !approval.expired) return true;
    if (approval && !activity.tools) return false;
    if (activity.routines) return true;
    if (message.kind === "routine.run") return message.routineRun?.status === "waiting" || message.routineRun?.status === "failed";
    return !message.automation || Boolean(message.automation.needsYou || message.automation.failed || message.automation.partial || message.automation.copyOf);
  });
}

/** The chat header's Chat activity button and, once opened, its two switches and the way to the bot's run history. */
export function ChatActivityControls({ activity, botId, style }: { activity: ChatActivity; botId: string; style?: CSSProperties }) {
  const dispatch = useStoreDispatch();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const label = t("chat.automation.activity");
  usePopoverDismiss(open, root, () => {
    if (root.current?.contains(document.activeElement)) trigger.current?.focus();
    setOpen(false);
  });
  return (
    <section ref={root} aria-label={label} className="relative shrink-0 justify-self-start" style={style}
      onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={label}
        title={label}
        onClick={() => setOpen((was) => !was)}
        className="flex h-9 items-center justify-center gap-2 rounded-full bg-ink/[0.06] px-3 text-[13px] text-ink-secondary hover:bg-ink/[0.1] hover:text-ink aria-expanded:bg-menu-active aria-expanded:text-ink @max-2xl/chathead:size-9 @max-2xl/chathead:px-0 touch:min-h-10 touch:min-w-10"
      >
        <List size={16} aria-hidden="true" />
        <span className="max-w-36 truncate @max-2xl/chathead:hidden">{label}</span>
      </button>
      <div id={panelId} hidden={!open} className={cn(MENU_SHEET, "absolute start-0 top-full z-10 mt-2 w-64 max-w-[calc(100vw-80px)] [&[hidden]]:hidden")}>
        <label className={cn(MENU_ROW, "cursor-pointer justify-between")}>
          {t("chat.automation.showInChat")}
          <Switch compact aria-label={t("chat.automation.showInChat")} checked={activity.routines} onClick={activity.toggleRoutines} />
        </label>
        <label className={cn(MENU_ROW, "cursor-pointer justify-between")}>
          {t("chat.automation.showTools")}
          <Switch compact aria-label={t("chat.automation.showTools")} checked={activity.tools} onClick={activity.toggleTools} />
        </label>
        {!isPlaceId(botId) && <>
          <div className={MENU_ITEM_SEPARATOR} />
          <button type="button" className={MENU_ROW} onClick={() => { setOpen(false); dispatch({ type: "showRoutines", section: "history", botId }); }}>
            <History size={16} aria-hidden="true" />{t("chat.automation.openLogs")}
          </button>
        </>}
      </div>
    </section>
  );
}
