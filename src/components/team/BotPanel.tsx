import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronLeft, X } from "lucide-react";

import { useBackLayer } from "@/hooks/use-back-layer";
import { t } from "@/lib/i18n";
import type { Bot, BotSettingsSection } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useTeamPeople } from "@/state/team-people";
import { usePanelLink } from "../bot-panel/panel-link";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { useConnected } from "./BotConnect";
import { useModelOf } from "./BotModel";
import { botReach, PAGE_TITLE, pageForLink, trailTo, type BotPage } from "./BotPages";
import { BotPanelHome } from "./BotPanelHome";
import { BotPanelPage } from "./BotPanelPages";
import { ROUND_BUTTON } from "./look";
import { TeamHeader } from "./TeamHeader";

/** The settings close with their bot, whoever deleted it: else those of the bot chosen next open in their place. */
function useCloseWithBot(id: string, close: () => void) {
  const store = useStoreRef();
  useLayoutEffect(() => () => { if (!store.state().bots.some((bot) => bot.id === id)) close(); }, [store, id, close]);
}

export function TeamBotPanel({ bot, derived, linkedSection: section, onClose }: {
  bot: Bot;
  derived: ReturnType<typeof useBotSettingsDerived>;
  linkedSection: BotSettingsSection | null;
  onClose: () => void;
}) {
  const team = useTeamPeople();
  useCloseWithBot(bot.id, onClose);
  const reach = botReach(bot, team?.admin ?? null);
  const connected = useConnected(bot, reach.level === "edit"), model = useModelOf(bot, reach);
  const link = usePanelLink();
  const landing = () => {
    const page = section && pageForLink(section, link, reach);
    return trailTo(page === "model" && !model ? null : page);
  };
  const [trail, setTrail] = useState<BotPage[]>(landing);
  const root = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null), left = useRef<BotPage | null>(null);
  const page = trail.at(-1) ?? null;

  useEffect(() => { if (section) setTrail(landing()); }, [section, link, reach.admin, reach.level]);
  // A focused control that is taken away leaves focus on the page's body (HTML's focus fix-up), out of reach of Escape.
  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
    const from = left.current;
    left.current = page;
    if (from === page || !root.current || root.current.contains(document.activeElement)) return;
    (root.current.querySelector<HTMLElement>(from ? `[data-bot-page="${from}"]` : "[data-panel-back]") ?? root.current.querySelector<HTMLElement>("[data-panel-back], [data-panel-close]"))?.focus();
  }, [page]);

  const back = () => setTrail((pages) => pages.slice(0, -1));
  useBackLayer(trail.length, back);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || !page) return;
    const dialog = event.target instanceof Element ? event.target.closest('[role="dialog"], [role="alertdialog"]') : null;
    if (dialog && !dialog.contains(event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    back();
  };

  const parent = trail.at(-2);
  const backTo = t("botPanel.backTo", { page: parent ? t(PAGE_TITLE[parent]) : bot.name });
  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <span id="bot-settings-title" hidden>{bot.name}</span>
      <TeamHeader
        start={page && <button type="button" data-panel-back="" aria-label={backTo} title={backTo} onClick={back} className={ROUND_BUTTON}><ChevronLeft size={18} aria-hidden="true" className="-ms-0.5 rtl:-scale-x-100" /></button>}
        end={<button type="button" data-panel-close="" aria-label={t("botSettings.simple.close")} title={t("botSettings.simple.close")} onClick={onClose} className={ROUND_BUTTON}><X size={16} aria-hidden="true" /></button>}>
        {page && <h3 className="truncate text-[15px] leading-5 text-ink">{t(PAGE_TITLE[page])}</h3>}
      </TeamHeader>
      <div ref={body} className="@container relative min-h-0 flex-1 overflow-y-auto px-2 pb-6">
        {page
          ? <BotPanelPage page={page} bot={bot} derived={derived} reach={reach} connected={connected} onOpen={(next) => setTrail([...trail, next])} />
          : <BotPanelHome bot={bot} derived={derived} reach={reach} connected={connected} onOpen={(next) => setTrail([next])} />}
      </div>
    </div>
  );
}
