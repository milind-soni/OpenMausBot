import { useState } from "react";
import { Lock, Search, Users, X } from "lucide-react";
import { hiddenFromSidebar } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { useShowThreads } from "@/lib/thread-preferences";
import { openBot, type Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { setTeamSide, teamsBot, teamThreadOf, useTeamSide, type TeamSide } from "@/state/team-side";
import { BotAvatar } from "./Avatar";
import { useCaptionChrome, WindowDragStrip } from "./DesktopCapabilities";

export function TeamBotDirectory() {
  const { dragProps } = useCaptionChrome();
  const bots = useStoreSelector(s => s.bots);
  const dispatch = useStoreDispatch();
  const { team } = useTeamSide();
  const showThreads = useShowThreads();
  const [query, setQuery] = useState("");
  const close = () => dispatch({ type: "showChat" });
  const open = (bot: Bot, side: TeamSide) => {
    setTeamSide(side, team);
    openBot(dispatch, bot, showThreads);
  };
  const shared = bots.filter(bot => !bot.hidden && !hiddenFromSidebar(bot, team?.person) && teamsBot(bot) && teamThreadOf(bot));
  const matches = shared.filter(bot => [bot.name, bot.title, bot.description, bot.section]
    .some(text => text?.toLowerCase().includes(query.trim().toLowerCase())));
  return <main data-team-bots="" className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-app text-ink"
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || imeComposing(event.nativeEvent)) return;
      event.preventDefault();
      if (query) setQuery("");
      else close();
    }}>
    <WindowDragStrip />
    <header {...dragProps} className="flex min-h-16 shrink-0 items-center gap-2 px-5 py-2 max-md:ps-14">
      <h2 className="min-w-0 flex-1 truncate text-[17px] font-semibold">{t("teamWelcome.bots")}</h2>
      <button type="button" aria-label={t("common.close")} className="ui-icon-button size-9 max-md:size-11" onClick={close}><X size={18} /></button>
    </header>
    <div className="mx-auto min-h-0 w-full max-w-[640px] flex-1 overflow-y-auto px-4 py-3">
      {shared.length > 0 && <label className="mb-3 flex items-center gap-2 rounded-xl bg-inset px-3 py-2.5 focus-within:ring-2 focus-within:ring-focus">
        <Search size={16} className="text-ink-secondary" />
        <input autoFocus type="search" aria-label={t("apps.searchBots")} placeholder={t("apps.searchBots")} value={query}
          onChange={event => setQuery(event.target.value)} className="min-w-0 flex-1 bg-transparent text-[14px] outline-none" />
      </label>}
      {!matches.length && <p className="p-4 text-center text-[14px] text-ink-secondary">{t(shared.length ? "apps.noBotsMatch" : "botAccess.overview.noBots")}</p>}
      {matches.map(bot => <div key={bot.id} role="group" aria-label={bot.name} data-team-bot={bot.id}
        className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline py-3 last:border-0">
        <BotAvatar bot={bot} size={36} />
        <div className="min-w-0 flex-1 basis-32">
          <div className="truncate text-[15px] font-medium">{bot.name}</div>
          <div className="truncate text-[13px] text-ink-secondary">{bot.description || bot.title || bot.section}</div>
        </div>
        <div className="flex max-w-full flex-wrap gap-1 max-sm:w-full">
          {team && bot.yourAccess !== "view" && <button type="button" className="ui-button gap-1.5 max-md:min-h-11" onClick={() => open(bot, "me")}>
            <Lock size={14} />{t("teamBots.private")}
          </button>}
          <button type="button" className="ui-button gap-1.5 max-md:min-h-11" onClick={() => open(bot, "team")}>
            <Users size={14} />{t("task.sharedChat")}
          </button>
        </div>
      </div>)}
    </div>
  </main>;
}
