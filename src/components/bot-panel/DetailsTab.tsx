import { Sparkles } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { currentTaskBot, type Bot } from "@/state/store";
import { EffortRow, ModelPicker } from "../ModelPicker";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { ComputerCard } from "./ComputerTab";
import { BotConversations } from "./Conversations";
import type { SimplePageId } from "./page-registry";
import { RoutinesCard } from "./Routines";
import { TryAsking } from "./TryAsking";
import { panelTabStackCls, RowIcon, rowCls, RowText } from "./rows";
import { useStoreSelector } from "@/state/store-select";
import { newChatBot } from "@/state/new-chat";

type Derived = ReturnType<typeof useBotSettingsDerived>;

/** While a blank chat is open the chat shows it, not the conversation it covers: the Model and Reasoning rows show and
 * set the blank chat's choices, which the first send applies to the conversation it makes. */
export function useShownThread(bot: Bot): Bot {
  const newChat = useStoreSelector((state) => state.newChat);
  return currentTaskBot(newChatBot(bot, newChat));
}

export function ModelRows({ bot, show }: { bot: Bot; show: "model" | "reasoning" }) {
  const thread = useShownThread(bot);
  return (
      <section data-panel-card="model">
        {show === "model" && <div data-panel-row="model" className={cn(rowCls, "rounded-[8px]")}>
          <ModelPicker
            key={thread.threadId}
            bot={thread}
            contained
            threadId={thread.threadId}
            label={<span className="flex shrink-0 items-center gap-2.5"><RowIcon icon={Sparkles} /><RowText title={t("model.simple.model")} /></span>}
          />
        </div>}
        {show === "reasoning" && <EffortRow bot={thread} threadId={thread.threadId} className="px-1 [&>*:first-child]:mt-0" />}
      </section>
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
      <ComputerCard bot={bot} />
      <TryAsking bot={bot} />
    </div>
  );
}
