import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";

import { t } from "@/lib/i18n";
import { userBotMenu } from "@/lib/own-team-bot";
import type { Bot } from "@/state/store";
import { useTeamPeople } from "@/state/team-people";
import { canShare } from "../bot-access/access";
import { AppRow } from "./AppRow";
import { BotFace } from "./BotFace";
import { DeleteForGood } from "./DeleteSheet";
import { useRowFocus } from "./ListPage";
import { Sheet } from "./Sheet";

/** The bots put away. Each comes back with Restore or goes for good from its menu; once none is left the sheet closes. */
export function ArchivedBotsSheet({ bots, onRestore, onClose }: { bots: readonly Bot[]; onRestore: (bot: Bot) => void; onClose: () => void }) {
  const team = useTeamPeople();
  const [asked, setAsked] = useState<string | null>(null);
  const { list, leaving } = useRowFocus(bots.map((bot) => bot.id));
  useEffect(() => { if (!bots.length) onClose(); }, [bots.length, onClose]);

  const mayDelete = (bot: Bot) => team?.admin === true || userBotMenu(bot, team?.me?.email).delete === "own";
  return (
    <>
      <Sheet title={t("sidebar.archived.title")} onClose={onClose} className="outline-none!" data={{ "data-archived-bots": String(bots.length) }}>
        <div ref={list}>
          <ul aria-label={t("sidebar.archived.title")} className="flex flex-col gap-1">
            {bots.map((bot) => (
              <AppRow key={bot.id} id={bot.id} icon={<BotFace bot={bot} animated={false} />} name={bot.name} line={bot.title}
                action={canShare(bot) ? { label: t("sidebar.archived.restore"), onPress: () => { leaving(bot.id); onRestore(bot); } } : undefined}
                menu={mayDelete(bot) ? [{ key: "delete", label: t("common.delete"), icon: <Trash2 />, onSelect: () => { leaving(bot.id); setAsked(bot.id); } }] : undefined} />
            ))}
          </ul>
        </div>
      </Sheet>
      {asked && <DeleteForGood id={asked} onClose={() => setAsked(null)} />}
    </>
  );
}
