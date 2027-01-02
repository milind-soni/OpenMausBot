import { PanelRightOpen } from "lucide-react";
import { t } from "@/lib/i18n";

export function OpenBesideButton({ title, onOpen }: { title: string; onOpen: () => void }) {
  return <button type="button" data-thread-open-beside="" aria-label={t("task.openBesideNamed", { title })} title={t("task.openBeside")}
    onClick={onOpen}
    className="flex h-6 w-0 shrink-0 items-center justify-center overflow-hidden rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink focus-visible:w-6 focus-visible:opacity-100 group-hover/thread:w-6 group-hover/thread:opacity-100 max-md:hidden touch:w-6 touch:opacity-70">
    <PanelRightOpen size={14} aria-hidden="true" className="rtl:-scale-x-100" />
  </button>;
}
