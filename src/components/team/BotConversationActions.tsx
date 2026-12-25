import { t } from "@/lib/i18n";
import { currentTaskBot, visibleMessages, type Bot } from "@/state/store";
import { useChatMoreItems } from "../ChatMoreMenu";
import type { SidebarMenuItem } from "../SidebarPopoverMenu";
import { BotRow } from "./BotRow";

const KEYS = ["share-team", "share-person", "copy", "download"] as const;

/** What this person can do with the conversation on screen, once something is said in it: share it, copy it or keep it as
 * a file. */
export function useConversationActions(bot: Bot): SidebarMenuItem[] {
  const { items } = useChatMoreItems(bot);
  if (visibleMessages(currentTaskBot(bot)).length === 0) return [];
  return KEYS.flatMap((key) => items.filter((item) => item.key === key && !item.disabled)).map((item) => ({
    ...item,
    label: item.key === "copy" ? t("chat.export.copyConversation") : item.key === "download" ? t("chat.export.downloadConversation") : item.label,
  }));
}

export function BotConversationActions({ bot }: { bot: Bot }) {
  return useConversationActions(bot).map((item) => (
    <BotRow key={item.key} data-bot-action={item.key} label={item.label} value={item.trailing} opens={false} onClick={item.onSelect} />
  ));
}
