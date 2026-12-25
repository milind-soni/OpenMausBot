import { Sparkles } from "lucide-react";

import { useAiSwitchPanelThread } from "@/lib/ai-switch";
import { t } from "@/lib/i18n";
import { currentTaskBot, type Bot } from "@/state/store";
import { EffortRow, ModelPicker } from "../ModelPicker";
import { PlacedModelPill } from "../PlacedModelPill";
import { isPlaceId } from "@/lib/place-chat";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { ComputerCard } from "./ComputerTab";
import { BotConversations } from "./Conversations";
import type { SimplePageId } from "./page-registry";
import { PendingCard } from "./Pending";
import { RoutinesCard } from "./Routines";
import { TryAsking } from "./TryAsking";
import { panelTabStackCls, RowIcon, rowCls, RowText } from "./rows";

type Derived = ReturnType<typeof useBotSettingsDerived>;

/** Bot settings show and change the bot's own model and reasoning, which new conversations and rooms run on; the chat
 * header picks them for one conversation. A "Switch AI" from a conversation's rescue row opens the picker for that
 * conversation until the person picks, and the pick still sets the bot's model: a room never reads a conversation's.
 * `threadId`: `bot` stands for that conversation, for someone who may change only its model. */
export function ModelRows({ bot, show, threadId }: { bot: Bot; show: "model" | "reasoning"; threadId?: string }) {
  const asked = useAiSwitchPanelThread(bot.id), switching = asked ?? threadId;
  if (show === "reasoning") return <EffortRow bot={bot} threadId={threadId} className="px-1 [&>*:first-child]:mt-0 in-data-bot-column:px-[9px] in-data-bot-column:[&_[aria-pressed=true]]:border-ink/30 in-data-bot-column:[&_button]:text-[13px]" />;
  // A bot of another place picks among its place's models, with the menu its chat's model button opens.
  if (isPlaceId(bot.id)) return (
    <div data-panel-row="model" className={rowCls}>
      <span className="flex min-w-0 flex-1 items-center gap-2.5"><RowIcon icon={Sparkles} /><RowText title={t("model.simple.model")} /></span>
      <PlacedModelPill bot={switching ? currentTaskBot(bot, switching) : currentTaskBot(bot)} quiet />
    </div>
  );
  return (
    <div data-panel-row="model" className={rowCls}>
      <ModelPicker
        key={switching ?? "bot"}
        bot={switching ? currentTaskBot(bot, switching) : bot}
        contained
        setsBotModel
        threadId={switching}
        label={<span className="flex shrink-0 items-center gap-2.5"><RowIcon icon={Sparkles} /><RowText title={t("model.simple.model")} /></span>}
      />
    </div>
  );
}

export function DetailsTab({ bot, derived, onOpen }: {
  bot: Bot;
  derived: Derived;
  onOpen: (page: SimplePageId) => void;
}) {
  return (
    <div data-panel-tabpanel="details" className={panelTabStackCls}>
      <BotConversations bot={bot} onOpen={onOpen} />
      <RoutinesCard bot={bot} routines={derived.botRoutines} onOpen={onOpen} />
      {!isPlaceId(bot.id) && <PendingCard key={bot.id} bot={bot} />}
      <ComputerCard bot={bot} />
      <TryAsking bot={bot} />
    </div>
  );
}
