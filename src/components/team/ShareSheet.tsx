import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { Sheet } from "./Sheet";

/** Who may use a bot, and who may change it. */
export function ShareSheet({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  return <Sheet title={t("botAccess.title", { bot: bot.name })} onClose={onClose} data={{ "data-share-sheet": bot.id }}>{null}</Sheet>;
}
