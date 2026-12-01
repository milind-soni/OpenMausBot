import { Plus } from "lucide-react";

import { t } from "@/lib/i18n";
import { otherAccountBackup } from "@/lib/other-account-backup";
import { providerName } from "@/lib/simple-model-menu";
import type { Bot, InstanceInfo } from "@/state/store";

/** "Use Claude (home) as a backup": one tap adds the bot's model on its other account of the same provider to its backups. */
export function OtherAccountBackupButton({ bot, instances, onAdd, className }: {
  bot: Pick<Bot, "modelSelection" | "fallback">;
  instances: readonly InstanceInfo[];
  onAdd: (fallback: NonNullable<Bot["fallback"]>) => void;
  className: string;
}) {
  const offer = otherAccountBackup(bot, instances);
  if (!offer) return null;
  return (
    <button
      type="button"
      data-backup-other-account={offer.instance.instanceId}
      title={t("model.fallback.otherAccountHint", { provider: providerName(offer.instance) })}
      onClick={() => onAdd([...(bot.fallback ?? []), { instanceId: offer.instance.instanceId, model: offer.model }])}
      className={className}
    >
      <Plus size={13} aria-hidden="true" className="shrink-0" />
      {t("model.fallback.otherAccount", { account: offer.instance.displayName })}
    </button>
  );
}
