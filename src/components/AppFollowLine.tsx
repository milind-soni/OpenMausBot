// The quiet line of a chat whose bot follows an email it sent. The row's own words are for clients that don't know the field.
import { Reply } from "lucide-react";
import { t } from "@/lib/i18n";

export function AppFollowLine() {
  return (
    <div data-app-follow className="flex min-w-0 items-center gap-1.5 py-0.5 pl-0.5 text-[12px] text-ink-tertiary">
      <Reply size={12} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate">{t("watch.card.following")}</span>
    </div>
  );
}
