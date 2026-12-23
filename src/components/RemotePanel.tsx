import { RotateCw } from "lucide-react";
import { useState } from "react";

import { chooseRemote, useChosenRemote, type BotRemote } from "@/lib/bot-remotes";
import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";
import { AppPlaceholder } from "./app/AppChrome";
import { LivePage } from "./app/LivePage";

/** The Remote tab: one of the bot's pages that work an app on the person's computer, filling the panel. */
export function RemotePanel({ botId, remotes }: { botId: string; remotes: readonly BotRemote[] | null }) {
  const dispatch = useStoreDispatch();
  const chosen = useChosenRemote(botId);
  const [reloads, setReloads] = useState(0);
  const remote = remotes?.find((one) => one.messageId === chosen) ?? remotes?.[0];
  if (!remotes || !remote) return <div className="flex min-h-0 flex-1 items-center justify-center"><AppPlaceholder height={120} loading /></div>;
  return (
    <>
      <div className="flex items-center gap-2 border-b border-hairline/40 px-4 pb-2.5" data-remote-bar>
        {remotes.length > 1 ? (
          <select value={remote.messageId} aria-label={t("computer.remote.choose")} onChange={(event) => chooseRemote(botId, event.target.value)}
            className="min-w-0 flex-1 truncate rounded-md bg-transparent py-1 text-[13px] font-medium text-ink outline-none hover:bg-ink/[0.06] focus-visible:ring-2 focus-visible:ring-accent/60">
            {remotes.map((one) => <option key={one.messageId} value={one.messageId}>{one.title}</option>)}
          </select>
        ) : <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{remote.title}</h2>}
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("computer.remote.reload")} title={t("computer.remote.reload")} onClick={() => setReloads((n) => n + 1)}>
          <RotateCw size={16} />
        </button>
      </div>
      <LivePage key={remote.messageId} page={{ botId, threadId: remote.threadId, messageId: remote.messageId }} title={remote.title} reloads={reloads}
        onClose={() => dispatch({ type: "toggleComputer", open: false })} />
    </>
  );
}
