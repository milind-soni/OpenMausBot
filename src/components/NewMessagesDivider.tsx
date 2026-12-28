import { t } from "@/lib/i18n";
import { UNREAD_DIVIDER_FADE_MS } from "@/lib/unread-divider";
import { cn } from "@/lib/cn";

export function NewMessagesDivider({ fading }: { fading: boolean }) {
  return (
    <div
      role="separator"
      aria-label={t("chat.newMessagesAria")}
      data-unread-divider
      className={cn(
        "grid ease-out transition-[grid-template-rows,opacity,margin-bottom] motion-reduce:transition-none",
        fading ? "-mb-3 grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
      )}
      style={{ transitionDuration: `${UNREAD_DIVIDER_FADE_MS}ms` }}
    >
      <div className="min-h-0 overflow-hidden">
        <div aria-hidden="true" data-unread-line="" className="animate-msg-in flex items-center gap-3 py-0.5">
          <span data-unread-rule="" className="h-px flex-1 bg-accent/40" />
          <span className="text-[12px] font-medium leading-4 text-accent-text">
            {t("chat.newMessages")}
          </span>
          <span data-unread-rule="" className="h-px flex-1 bg-accent/40" />
        </div>
      </div>
    </div>
  );
}
