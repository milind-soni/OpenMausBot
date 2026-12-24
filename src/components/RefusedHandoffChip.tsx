// A hand-off coordinate_bots refused: the bot named a teammate it may not reach, and nothing was sent.
import { Ban } from "lucide-react";
import type { Message } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { BotAvatar } from "./Avatar";

const HINT = { apart: "chat.handoffRefusedHint", department: "chat.handoffRefusedHintDepartment", rules: "chat.handoffRefusedHintRules" } as const;

export function RefusedHandoffChip({ message }: { message: Message }) {
  const refused = message.handoffRefused;
  const bot = useStoreSelector((state) => (refused ? state.bots.find((candidate) => candidate.id === refused.botId) : undefined));
  if (!refused) return null;
  return (
    <div className="flex justify-start">
      <span data-handoff-refused={refused.botId} className="ui-pill text-danger" title={t(HINT[refused.reason ?? "apart"], { name: refused.name })}>
        {bot ? <BotAvatar bot={bot} state="happy" size={16} animated={false} /> : <Ban size={13} aria-hidden="true" />}
        <span className="max-w-[480px] truncate">{t("chat.handoffRefused", { name: refused.name })}</span>
      </span>
    </div>
  );
}
