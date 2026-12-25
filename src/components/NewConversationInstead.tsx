import { Eye } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useTeamShell } from "@/lib/team-shell";
import type { Bot } from "@/state/store";
import { AskToChat } from "./bot-access/AskToChat";
import { COMPOSER_LINE } from "./team/look";

/** In place of the composer where this person may not write: a Cloud guest in someone else's conversation, or a team
 * bot they can only view. */
export function NewConversationInstead({ bot, room = false, onNew }: { bot?: Pick<Bot, "id" | "name" | "yourAccess" | "createdBy" | "reportsTo" | "defaultBot" | "accessAsked">; room?: boolean; onNew: () => void }) {
  const shell = useTeamShell();
  const box = shell ? COMPOSER_LINE : "pointer-events-auto mx-5 mb-4 flex items-center gap-3 rounded-2xl border border-hairline/60 bg-raised px-4 py-3 text-[13px] text-ink-secondary";
  if (bot?.yourAccess === "view") {
    return (
      <div className={cn("flex-wrap", box)} data-testid="view-only-composer">
        {!shell && <Eye size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
        <p className={cn("min-w-0 flex-1", shell && "text-balance")}>{t(room ? shell ? "room.viewOnly" : "botAccess.viewOnlyRoom" : shell ? "botAccess.viewNotUse" : "botAccess.viewOnly", { bot: bot.name })}</p>
        <AskToChat bot={bot} />
      </div>
    );
  }
  return (
    <div className={cn("justify-between", box)} data-testid="cloud-guest-composer">
      <p>{t("chat.cloudGuest.notYours")}</p>
      <button type="button" onClick={onNew} className="shrink-0 rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white">
        {t("chat.cloudGuest.newConversation")}
      </button>
    </div>
  );
}
