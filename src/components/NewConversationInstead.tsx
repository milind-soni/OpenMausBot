import { Eye } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useTeamShell } from "@/lib/team-shell";
import type { Bot } from "@/state/store";
import { AskToChat } from "./bot-access/AskToChat";

/** In place of the composer where this person may not write: a Cloud guest in someone else's conversation, or a team
 * bot they can only view. */
export function NewConversationInstead({ bot, room = false, onNew }: { bot?: Pick<Bot, "id" | "name" | "yourAccess" | "createdBy" | "reportsTo" | "defaultBot">; room?: boolean; onNew: () => void }) {
  const shell = useTeamShell();
  const box = shell ? "mx-4 min-h-11 rounded-[22px] bg-raised py-1 ps-4 pe-1" : "mx-5 rounded-2xl border border-hairline/60 bg-raised px-4 py-3";
  if (bot?.yourAccess === "view") {
    return (
      <div className={cn("pointer-events-auto mb-4 flex flex-wrap items-center gap-3", box)} data-testid="view-only-composer">
        {!(shell && room) && <Eye size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
        <p className="min-w-0 flex-1 text-[13px] text-ink-secondary">{t(room ? shell ? "room.viewOnly" : "botAccess.viewOnlyRoom" : "botAccess.viewOnly", { bot: bot.name })}</p>
        <AskToChat bot={bot} />
      </div>
    );
  }
  return (
    <div className={cn("pointer-events-auto mb-4 flex items-center justify-between gap-3", box)} data-testid="cloud-guest-composer">
      <p className="text-[13px] text-ink-secondary">{t("chat.cloudGuest.notYours")}</p>
      <button type="button" onClick={onNew} className="shrink-0 rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white">
        {t("chat.cloudGuest.newConversation")}
      </button>
    </div>
  );
}
