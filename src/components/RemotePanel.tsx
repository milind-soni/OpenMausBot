import { RotateCw } from "lucide-react";
import { useState } from "react";

import { chooseRemote, useChosenRemote, type BotRemote } from "@/lib/bot-remotes";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";
import { AppPlaceholder } from "./app/AppChrome";
import { LivePage } from "./app/LivePage";
import { TAB_PANEL_FOCUS, tabPanelProps } from "./computer-panel-tabs";
import { Select } from "./Select";

/** The Remote tab: one of the bot's pages that work an app on the person's computer, filling the panel. */
export function RemotePanel({ botId, remotes }: { botId: string; remotes: readonly BotRemote[] | null }) {
  const dispatch = useStoreDispatch();
  const chosen = useChosenRemote(botId);
  const [reloads, setReloads] = useState(0);
  const remote = remotes?.find((one) => one.messageId === chosen) ?? remotes?.[0];
  if (remotes && !remote) return null;
  if (!remotes || !remote) return <div {...tabPanelProps("remote")} className="flex min-h-0 flex-1 items-center justify-center"><AppPlaceholder height={120} loading /></div>;
  return (
    <div {...tabPanelProps("remote")} className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", TAB_PANEL_FOCUS)}>
      <div className="flex items-center gap-2 border-b border-hairline/40 px-4 pb-2.5" data-remote-bar>
        {remotes.length > 1 ? (
          <>
          <Select variant="ghost" value={remote.messageId} aria-label={t("computer.remote.choose")} onChange={(event) => chooseRemote(botId, event.target.value)}>
            {remotes.map((one) => <option key={one.messageId} value={one.messageId}>{one.title}</option>)}
          </Select>
          <span className="flex-1" />
          </>
        ) : <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{remote.title}</h2>}
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("computer.remote.reload")} title={t("computer.remote.reload")} onClick={() => setReloads((n) => n + 1)}>
          <RotateCw size={16} />
        </button>
      </div>
      <LivePage key={remote.messageId} page={{ botId, threadId: remote.threadId, messageId: remote.messageId }} title={remote.title} reloads={reloads}
        onClose={() => dispatch({ type: "toggleComputer", open: false })} />
    </div>
  );
}
