// The one setting that fixes a failed turn, on its row: the bot's model picker when its AI is out of credits, limited,
// overloaded or cannot run the model (at a usage limit, with a one-tap backup on its other account of that provider), and Spending when the workspace reached its spend limit. Sign-in has its own
// control on the row already (EngineSetup).
import type { ReactNode } from "react";

import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { Message } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { settingFix } from "../../shared/setting-fixes";
import { ModelPicker } from "./ModelPicker"; import { OtherAccountBackupButton } from "./OtherAccountBackupButton"; import { isPlaceId } from "@/lib/place-chat";

export type FailedTurnAction = { label: string; onClick: () => void };

const USAGE_LIMIT_NOTICE = /^chat\.notice\.(?:usageLimit|usageLimitResets|claudeLimit\w*)$/;
const usageLimited = (tool: NonNullable<Message["tool"]>) =>
  tool.limitResetsAt !== undefined || USAGE_LIMIT_NOTICE.test(tool.nameCode ?? "") || /\bhas reached its usage limit\b/i.test(tool.name);

const line = (text: string) => <p data-failed-turn-fix="line" className="mt-1.5 text-[13px] text-ink-secondary">{text}</p>;

/** What the row offers besides Retry: `action` takes Retry's place (null: no Retry, nothing to tap), `control` sits
 * below. The model picker needs the bot's own conversation (`threadId`); a room's row and the phone layout, whose
 * header has no picker either, leave it out. */
export function useFailedTurnFix(tool: NonNullable<Message["tool"]>, botId: string | undefined, threadId: string | undefined): { action?: FailedTurnAction | null; control?: ReactNode } {
  const dispatch = useStoreDispatch();
  const bot = useStoreSelector((state) => (botId ? state.bots.find((candidate) => candidate.id === botId) : undefined));
  const phone = useMediaQuery(PHONE_LAYOUT), admin = useOwnerOrAdmin() !== false, advanced = useAdvancedMode();
  const { instances } = useStoreSelector((state) => ({ instances: state.instances }), sameFields);
  // A dropped stream keeps Retry (the engine calls it retriable); the line says how to go on without repeating work.
  if (/^error: (?:(?:Error|Internal error|RetriableError): )*Stream ended without turnEnded\b/i.test(tool.name)) {
    return { control: line(t("chat.error.streamDroppedContinue")) };
  }
  // A My Cloud bot open in place: its spending and its model are My Cloud's, set on its own page.
  const fix = botId && isPlaceId(botId) ? null : settingFix(tool);
  if (fix === "spend-limit") {
    if (!admin) return { action: null, control: line(t("chat.error.askOwnerSpendLimit")) };
    if (!advanced) return { action: null, control: line(t("chat.error.raiseSpendLimitAdvanced")) };
    return { action: { label: t("chat.error.openSpending"), onClick: () => dispatch({ type: "toggleAppSettings", open: true, section: "usage" }) } };
  }
  if (fix === "model" && bot && threadId && !phone) {
    return { control: (
      <div data-failed-turn-fix="model" className="mt-1.5 flex flex-wrap items-center gap-2">
        <ModelPicker bot={bot} threadId={threadId} contained size="sm" label={<span className="text-[13px] text-ink-secondary">{t("chat.error.switchModel")}</span>} />
        {usageLimited(tool) && (
          <OtherAccountBackupButton bot={bot} instances={instances} onAdd={(fallback) => dispatch({ type: "updateBot", botId: bot.id, patch: { fallback } })}
            className="flex min-w-0 items-center gap-1 truncate rounded-full border border-hairline px-2.5 py-1 text-[13px] text-ink hover:bg-raised-hover" />
        )}
      </div>
    ) };
  }
  return {};
}
