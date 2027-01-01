import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStoreSelector } from "@/state/store-select";

/** How far this server's webhook address reaches when no outside service can send to it, else null. */
export function useLocalWebhookReach(): "computer" | "network" | null {
  const reach = useStoreSelector((state) => state.webhookIngress?.reach);
  return reach === "computer" || reach === "network" ? reach : null;
}

/** Says which apps can use a webhook address no outside service can reach, and what to use for the others. */
export function WebhookReachNote({ className }: { className?: string }) {
  const reach = useLocalWebhookReach();
  if (!reach) return null;
  return (
    <p data-webhook-reach={reach} className={cn("text-[12px] leading-relaxed text-ink-secondary", className)}>
      {t(reach === "computer" ? "automations.address.localOnly" : "automations.address.networkOnly")} {t("automations.address.outside", { option: t("automations.newBox.whenAppEvent") })}
    </p>
  );
}
