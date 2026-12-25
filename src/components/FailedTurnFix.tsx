// The one setting that fixes a failed turn, on its row: the bot's model picker when its AI is out of credits, limited,
// overloaded or cannot run the model, and Spending when the workspace reached its spend limit. Sign-in has its own
// control on the row already (EngineSetup).
import type { ReactNode } from "react";

import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useTeamLimit } from "@/lib/team-limit";
import { useTeamShell } from "@/lib/team-shell";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { saysModelIsGone, settingFix, TEAM_LIMIT_ROW } from "../../shared/setting-fixes";
import { ModelPicker } from "./ModelPicker"; import { isPlaceId } from "@/lib/place-chat";

export type FailedTurnAction = { label: string; onClick: () => void };

const line = (text: string) => <p data-failed-turn-fix="line" className="mt-1.5 text-[13px] text-ink-secondary">{text}</p>;

/** What the row offers besides Retry: `action` takes Retry's place (null: no Retry, nothing to tap), `control` sits
 * below, `more` goes on after the row's own words, and `calm` is a stop that is no alarm. The model picker needs the
 * bot's own conversation (`threadId`); a room's row and the phone layout, whose header has no picker either, leave it
 * out. */
export function useFailedTurnFix(tool: NonNullable<Message["tool"]>, botId: string | undefined, threadId: string | undefined): { action?: FailedTurnAction | null; control?: ReactNode; more?: string; calm?: boolean } {
  const dispatch = useStoreDispatch();
  const bot = useStoreSelector((state) => (botId ? state.bots.find((candidate) => candidate.id === botId) : undefined));
  const phone = useMediaQuery(PHONE_LAYOUT), admin = useOwnerOrAdmin() !== false, advanced = useAdvancedMode(), shell = useTeamShell(), limit = useTeamLimit();
  // A dropped stream keeps Retry (the engine calls it retriable); the line says how to go on without repeating work.
  if (/^error: (?:(?:Error|Internal error|RetriableError): )*Stream ended without turnEnded\b/i.test(tool.name)) {
    return { control: line(t("chat.error.streamDroppedContinue")) };
  }
  // A My Cloud bot open in place: its spending and its model are My Cloud's, set on its own page.
  const fix = botId && isPlaceId(botId) ? null : settingFix(tool);
  if (fix === "spend-limit") {
    const team = tool.nameCode === TEAM_LIMIT_ROW, spending = () => dispatch({ type: "toggleAppSettings", open: true, section: "usage" });
    if (team && shell) {
      const offer = !limit ? {} : threadId ? { action: null } : admin ? { action: { label: t("teamChat.limitRaise"), onClick: spending } } : { action: null, more: t("teamChat.limitAdmin") };
      return { ...offer, calm: true };
    }
    if (limit && threadId) return { action: null };
    if (!admin) return { action: null, control: line(t(team ? "teamChat.limitAdmin" : "chat.error.askOwnerSpendLimit")) };
    if (!advanced && !shell) return { action: null, control: line(t("chat.error.raiseSpendLimitAdvanced")) };
    return { action: { label: t("chat.error.openSpending"), onClick: spending } };
  }
  if (fix === "model" && bot && threadId && !phone) {
    const followsBot = bot.tasks?.find((task) => task.threadId === threadId)?.followsBotModel !== false;
    return { control: <div data-failed-turn-fix="model" className="mt-1.5"><ModelPicker bot={bot} threadId={threadId} setsBotModel={followsBot && saysModelIsGone(tool, bot.modelSelection.model)} contained size="sm" label={<span className="text-[13px] text-ink-secondary">{t("chat.error.switchModel")}</span>} /></div> };
  }
  return {};
}
