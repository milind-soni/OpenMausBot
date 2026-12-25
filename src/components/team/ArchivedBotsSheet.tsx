import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";

import { t } from "@/lib/i18n";
import { userBotMenu } from "@/lib/own-team-bot";
import { api, type Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { canShare } from "../bot-access/access";
import { AppRow } from "./AppRow";
import { BotFace } from "./BotFace";
import { DeleteSheet } from "./DeleteSheet";
import { useRowFocus } from "./ListPage";
import { Sheet } from "./Sheet";
import { failureOf } from "./TeamPageRow";

/** The bots put away. Each comes back with Restore or goes for good from its menu; once none is left the sheet closes. */
export function ArchivedBotsSheet({ bots, onRestore, onClose }: { bots: readonly Bot[]; onRestore: (bot: Bot) => void; onClose: () => void }) {
  const dispatch = useStoreDispatch(), team = useTeamPeople();
  const [asked, setAsked] = useState<Bot | null>(null);
  const { list, leaving } = useRowFocus(bots.map((bot) => bot.id));
  useEffect(() => { if (!bots.length) onClose(); }, [bots.length, onClose]);

  const mayDelete = (bot: Bot) => team?.admin === true || userBotMenu(bot, team?.me?.email).delete === "own";
  const remove = (bot: Bot) => {
    leaving(bot.id);
    return api<{ notice?: string } | null>(`/api/bots/${bot.id}`, { method: "DELETE" }).then((answer) => {
      if (answer?.notice) dispatch({ type: "notice", notice: { kind: "note", botName: null, text: answer.notice } });
    }, (cause: unknown) => failureOf(cause, t("teamFiles.error.failed"), () => {}).text);
  };
  return (
    <>
      <Sheet title={t("sidebar.archived.title")} onClose={onClose} className="outline-none!" data={{ "data-archived-bots": String(bots.length) }}>
        <div ref={list}>
          <ul aria-label={t("sidebar.archived.title")} className="flex flex-col gap-1">
            {bots.map((bot) => (
              <AppRow key={bot.id} id={bot.id} icon={<BotFace bot={bot} animated={false} />} name={bot.name} line={bot.title}
                action={canShare(bot) ? { label: t("sidebar.archived.restore"), onPress: () => { leaving(bot.id); onRestore(bot); } } : undefined}
                menu={mayDelete(bot) ? [{ key: "delete", label: t("common.delete"), icon: <Trash2 />, onSelect: () => setAsked(bot) }] : undefined} />
            ))}
          </ul>
        </div>
      </Sheet>
      {asked && <DeleteSheet name={asked.name} line={t("teamList.deleteBot")} onClose={() => setAsked(null)} onDelete={() => remove(asked)} />}
    </>
  );
}
