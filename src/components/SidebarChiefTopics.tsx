import { useState } from "react";
import { ChevronRight, CircleCheck, Clock3, CircleAlert } from "lucide-react";
import { cn } from "@/lib/cn";
import { exchangeEnded, type ExchangeState } from "@/lib/bot-exchanges";
import { chiefTopics, type ChiefTopic } from "@/lib/chief-topics";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { landOnSearchHit } from "@/lib/focus-message";
import { useStoreRef } from "@/state/store-ref";
import { useBotExchanges } from "@/lib/use-bot-exchanges";
import { isPlacedBot } from "@/lib/place-rows";
import { botOpensTo, openTaskRow } from "@/state/thread-navigation";
import type { Action, Bot } from "@/state/store";
import type { Dispatch } from "react";

const status: Record<ExchangeState, LocaleKey> = {
  asking: "task.queued", working: "chat.activity.working", "needs-you": "needsYou.title",
  answered: "chat.handoff.done", stopped: "chat.turnStopped", expired: "chat.handoff.failed", failed: "chat.handoff.failed",
};

type Opening = { dispatch: Dispatch<Action>; onOpened?: () => void };
type ChiefRows = { primary: Bot | null; unsectionedChief: Bot | null; sectionChiefs: Bot[] };

export function SidebarChiefTopics({ rows: { primary, unsectionedChief, sectionChiefs }, ...opening }: { rows: ChiefRows } & Opening) {
  const onlyDepartmentChief = sectionChiefs.length === 1 ? sectionChiefs[0] : null;
  const chief = unsectionedChief ?? (primary?.chiefOfStaff ? primary : onlyDepartmentChief);
  return chief && !isPlacedBot(chief) ? <TopicsOf bot={chief} {...opening} /> : null;
}

function TopicsOf({ bot, dispatch, onOpened }: { bot: Bot } & Opening) {
  const threadId = botOpensTo(bot, false), store = useStoreRef();
  const [since] = useState(() => Math.max(0, Date.now() - 7 * 86_400_000));
  const home = bot.tasks?.find((task) => task.threadId === threadId);
  const working = home?.busy || home?.waitingForTeammates || (bot.threadId === threadId && bot.busy) || false;
  const { job } = useBotExchanges(threadId, since, working);
  const topics = job ? chiefTopics(job, bot.id, threadId) : [];
  if (!topics.length) return null;
  const open = (entry: ChiefTopic) => {
    if (entry.messageId) {
      void landOnSearchHit({ botId: bot.id, threadId, messageId: entry.messageId, onActivePath: true }, store.state(), dispatch, false)
        .catch(() => dispatch({ type: "error", message: t("chat.find.unavailable") }));
    } else openTaskRow(dispatch, bot, threadId);
    onOpened?.();
  };
  const rows = (items: ChiefTopic[]) => <ul>{items.map((entry) => {
    const title = entry.title ?? t("server.teammates.teammateWork");
    const label = t(status[entry.state]);
    const Icon = entry.state === "answered" ? CircleCheck : entry.state === "failed" || entry.state === "needs-you" ? CircleAlert : Clock3;
    return <li key={entry.id} className="border-b border-hairline last:border-0">
      <button type="button" onClick={() => open(entry)} title={title}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-start hover:bg-ink/[0.06] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
        <span className="min-w-0 flex-1">
          <span dir="auto" className="block truncate text-[13px] font-medium text-ink">{title}</span>
          <span dir="auto" className="block truncate text-[12px] text-ink-secondary">{[label, ...entry.agents].join(" · ")}</span>
        </span>
        <Icon size={15} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary", entry.state === "needs-you" && "text-warning")} />
      </button>
    </li>;
  })}</ul>;
  const active = topics.filter((entry) => !exchangeEnded(entry.state));
  const recent = topics.filter((entry) => exchangeEnded(entry.state)).slice(0, 12);
  return <section aria-label={t("activity.title")} className="mx-1 mb-2 min-w-0">
    <h2 className="px-2.5 py-1 text-[12px] font-medium text-ink-secondary">{t("activity.title")}</h2>
    {active.length > 0 && rows(active)}
    {recent.length > 0 && <details className="group/recent">
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1 rounded-lg px-2.5 text-[12px] text-ink-secondary hover:bg-ink/[0.06] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} aria-hidden="true" className="group-open/recent:rotate-90 rtl:-scale-x-100" />{t("home.recent")}
      </summary>
      {rows(recent)}
    </details>}
  </section>;
}
