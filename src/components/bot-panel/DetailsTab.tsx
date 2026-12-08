import { ChevronRight, Lightbulb, Sparkles } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { currentTaskBot, type Bot } from "@/state/store";
import { useChatMoreItems } from "../ChatMoreMenu";
import { UsageGauges } from "../EngineUsage";
import { EffortRow, ModelPicker } from "../ModelPicker";
import type { SidebarMenuItem } from "../SidebarPopoverMenu";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { BotConversations } from "./Conversations";
import { BotKeeps } from "./Keeps";
import type { SimplePageId } from "./page-registry";
import { TryAsking } from "./TryAsking";
import { CardLabel, panelTabStackCls, RowIcon, rowCls, RowText } from "./rows";
import { useStoreSelector } from "@/state/store-select";
import { newChatBot } from "@/state/new-chat";

type Derived = ReturnType<typeof useBotSettingsDerived>;

export const CONVERSATION_ITEMS = ["find", "start-fresh", "set-main", "share-team", "share-person", "usage", "activity", "inspector"];

/** A ⋯ menu item drawn as a panel row: the same label, icon, value and handler. */
export function ItemRow({ item }: { item: SidebarMenuItem }) {
  // Only the usage value is long text that should wrap; shortcuts and other values keep their full width.
  const wrapsValue = item.key === "usage";
  // A row that is off says why under its name, and Start fresh says how it differs from New conversation.
  const note = item.disabled && item.key === "set-main" ? item.title : item.key === "start-fresh" ? t("botPanel.startFresh.note") : undefined;
  const label = <span className={cn("min-w-0 truncate text-[14px] font-medium", !wrapsValue && "flex-1", item.active ? "text-accent-text" : "text-ink")}>{item.label}</span>;
  return (
    <button
      type="button"
      data-panel-item={item.key}
      disabled={item.disabled}
      title={item.title}
      aria-description={item.disabled ? item.title : undefined}
      aria-pressed={item.active || undefined}
      onClick={item.onSelect}
      className={cn(rowCls, "w-full rounded-[8px] text-left enabled:hover:bg-ink/[0.04] disabled:cursor-default disabled:opacity-45")}
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-ink-secondary [&_svg]:size-4" aria-hidden="true">
        {item.icon}
      </span>
      {note ? (
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {label}
          <span data-panel-item-note="" className="text-[12px] font-normal leading-4 text-ink-secondary">{note}</span>
        </span>
      ) : label}
      {item.trailing && <span className={cn("flex items-center", wrapsValue ? "min-w-0 flex-1 justify-end text-right" : "shrink-0")}>{item.trailing}</span>}
      {!["find", "start-fresh", "set-main"].includes(item.key) && <ChevronRight size={15} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />}
    </button>
  );
}

export function DetailsTab({ bot, derived, onOpen }: {
  bot: Bot;
  derived: Derived;
  onOpen: (page: SimplePageId) => void;
}) {
  const { items } = useChatMoreItems(bot);
  // While a blank chat is open the chat shows it, not the conversation it covers: the Model and Reasoning rows show and
  // set the blank chat's choices, which the first send applies to the conversation it makes.
  const newChat = useStoreSelector((state) => state.newChat);
  const thread = currentTaskBot(newChatBot(bot, newChat));
  const conversationItems = CONVERSATION_ITEMS.flatMap((key) => items.filter((item) => item.key === key));

  return (
    <div data-panel-tabpanel="details" className={panelTabStackCls}>
      {/* One row style down the whole tab: flat rows under quiet labels, no cards. */}
      <section data-panel-card="model">
        <CardLabel>{t("botPanel.section.configuration")}</CardLabel>
        {/* The limits sit under the row as the model menu's labelled bars, so the model's name keeps the row's width. */}
        <div data-panel-row="model" className={cn(rowCls, "rounded-[8px] [&_[data-tour=model]]:max-w-none [&_[data-usage-bars]]:hidden")}>
          <ModelPicker
            key={thread.threadId}
            bot={thread}
            contained
            threadId={thread.threadId}
            label={<span className="flex shrink-0 items-center gap-2.5"><RowIcon icon={Sparkles} /><RowText title={t("model.simple.model")} /></span>}
          />
        </div>
        <UsageGauges engine={thread.modelSelection.instanceId} className="-mt-1.5 justify-end px-3.5 pb-1" />
        {/* The picker hides its own reasoning row when contained, so this tab draws it as its own row. */}
        <EffortRow
          bot={thread}
          threadId={thread.threadId}
          compact
          className={cn(rowCls, "min-w-0 flex-1 rounded-[8px]")}
          label={<span className="flex shrink-0 items-center gap-2.5"><RowIcon icon={Lightbulb} /><RowText title={t("botSettings.simple.thinking")} /></span>}
        />
      </section>

      <BotKeeps bot={bot} routines={derived.botRoutines} onOpen={onOpen} />

      <BotConversations bot={bot} />

      <TryAsking bot={bot} />

      {conversationItems.length > 0 && (
        <section data-panel-card="conversation">
          <CardLabel>{t("botPanel.section.conversation")}</CardLabel>
          {conversationItems.map((item) => <ItemRow key={item.key} item={item} />)}
        </section>
      )}
    </div>
  );
}
