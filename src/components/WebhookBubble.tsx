import { Webhook } from "lucide-react";
import { t } from "@/lib/i18n";
import type { WebhookMessageView } from "@/lib/webhook-message";

export function WebhookBubble({ webhookView }: { webhookView: WebhookMessageView }) {
  return (
    <div className="min-w-[300px] max-w-[520px]">
      <div className="flex items-center gap-2 border-b border-accent/15 bg-accent/[0.055] px-4 py-2.5 text-[12px] font-medium text-accent">
        <Webhook size={13} />
        <span>{webhookView.app ? t("chat.appTask", { source: webhookView.app }) : t("chat.webhookTask")}</span>
      </div>
      <div className="chat-text px-4 py-3 whitespace-pre-wrap">{webhookView.task}</div>
      {webhookView.payload && (
        <details className="border-t border-hairline/30 bg-inset/25 px-4 py-2.5 text-[12px] text-ink-secondary">
          <summary className="cursor-pointer select-none hover:text-ink">{t("chat.viewPayload")}</summary>
          <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-hairline/25 bg-black/25 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-secondary">{webhookView.payload}</pre>
        </details>
      )}
    </div>
  );
}
