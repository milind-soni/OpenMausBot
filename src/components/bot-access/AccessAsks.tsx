import { X } from "lucide-react";

import { atLeast, sharedLevel, type BotAccess } from "../../../shared/bot-access";
import type { InboxRow } from "../../../shared/inbox";
import { t } from "@/lib/i18n";
import { settleInboxRow, useInboxView } from "@/state/inbox";
import { useTeamPeople } from "@/state/team-people";
import { askOf, choiceResponse } from "../inbox/inbox-view";
import { useInboxActions } from "../inbox/use-inbox-actions";
import { ROW_LINE, ROW_NAME } from "../team/look";
import { personOf } from "./access";
import { EntryFace, SHEET_ROW } from "./ShareControls";

const asksFor = (row: InboxRow, botId: string, access: BotAccess) => {
  const ask = row.card?.accessRequest;
  return ask?.botId === botId && askOf(row) === "question" && !atLeast(sharedLevel(access, ask.email), "chat") ? ask : null;
};

export function AccessAsks({ botId, access, onAllowed }: { botId: string; access: BotAccess; onAllowed: (name: string) => void }) {
  const view = useInboxView(), team = useTeamPeople();
  const { answer } = useInboxActions(view);
  const asks = (view?.rows ?? []).flatMap((row) => { const ask = asksFor(row, botId, access); return ask ? [{ row, ask }] : []; });
  if (!asks.length) return null;
  const settle = (row: InboxRow, label: string) => {
    answer(row, choiceResponse(row, label));
    settleInboxRow(row);
  };
  return (
    <ul className="mb-4 flex flex-col">
      {asks.map(({ row, ask }) => (
        <li key={row.id} data-access-ask={ask.email} className={SHEET_ROW}>
          <EntryFace person={personOf(ask.email, team) ?? { email: ask.email, name: ask.name, role: "member" }} size={36} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span dir="auto" className={ROW_NAME}>{ask.name}</span>
            <span className={ROW_LINE}>{t("share.wants")}</span>
          </span>
          <button type="button" aria-label={`${t("botAccess.request.allow")}, ${ask.name}`} onClick={() => { settle(row, t("botAccess.request.allow")); onAllowed(ask.name); }} className="ui-button h-8 rounded-full px-4 text-[15px] font-normal touch:h-10">{t("botAccess.request.allow")}</button>
          <button type="button" aria-label={`${t("botAccess.request.notNow")}, ${ask.name}`} title={t("botAccess.request.notNow")} onClick={() => settle(row, t("botAccess.request.notNow"))}
            className="-ms-1 flex size-8 shrink-0 items-center justify-center rounded-full text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink touch:size-10"><X size={16} aria-hidden="true" /></button>
        </li>
      ))}
    </ul>
  );
}
