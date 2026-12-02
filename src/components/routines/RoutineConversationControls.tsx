import { RunConversationChoice } from "@/components/automations/RunConversationChoice";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export function RoutineConversationControls({ advanced, recurrence, sameConversation, onSameConversationChange, continuity, onContinuityChange }: {
  advanced: boolean;
  recurrence: string;
  sameConversation: boolean;
  onSameConversationChange: (value: boolean) => void;
  continuity: boolean;
  onContinuityChange: (value: boolean) => void;
}) {
  return <>
    {recurrence !== "limit_reset" && <div className={cn(advanced && "ml-8")}>
      <RunConversationChoice value={sameConversation} onChange={onSameConversationChange} />
    </div>}
    {recurrence !== "none" && <label className={cn("flex items-start gap-3 rounded-xl border border-hairline/40 bg-inset/40 px-3.5 py-3", advanced && "ml-8")}>
      <input type="checkbox" aria-label={t("routines.continuityLabel")} checked={continuity} onChange={(event) => onContinuityChange(event.target.checked)} className="mt-0.5 accent-accent" />
      <span>
        <span className="block text-[13px] font-medium text-ink">{t("routines.continuityLabel")}</span>
        <span className="mt-1 block text-[11px] leading-relaxed text-ink-secondary">{t("routines.continuityHelp")}</span>
      </span>
    </label>}
  </>;
}
