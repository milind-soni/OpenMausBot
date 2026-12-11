import { t } from "@/lib/i18n";
import { MAX_CONCURRENT_BOT_THREADS } from "../../../shared/bot-threads";
import type { Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { Select } from "../Select";

const SAME = "";

/** This bot's own cap on threads running at once; the rest wait as Queued. Absent follows the number in Settings. */
export function BotThreadCap({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const config = useStoreSelector((state) => state.config);
  if (config?.cloudStarter === true) return null;
  const everyone = config?.threads?.maxConcurrentPerBot ?? 3;
  const set = (value: string) => dispatch({ type: "updateBot", botId: bot.id, patch: { maxThreads: value === SAME ? null : Number(value) } });
  return (
    <div className="rounded-xl bg-card p-4" data-bot-thread-cap>
      <label htmlFor="bot-thread-cap" className="text-[15px] font-medium text-ink">{t("bot.threadCap.title")}</label>
      <div className="mt-0.5 text-[13px] text-ink-secondary">{t("bot.threadCap.help")}</div>
      <Select className="mt-3 max-w-full" id="bot-thread-cap" value={bot.maxThreads ? String(bot.maxThreads) : SAME} onChange={(event) => set(event.target.value)}>
        <option value={SAME}>{t("bot.threadCap.same", { count: everyone })}</option>
        {Array.from({ length: MAX_CONCURRENT_BOT_THREADS }, (_, i) => i + 1).map((limit) => <option key={limit} value={limit}>{limit}</option>)}
      </Select>
    </div>
  );
}
