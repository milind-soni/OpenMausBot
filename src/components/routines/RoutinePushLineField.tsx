import { useId } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ROUTINE_PUSH_LINE_MAX } from "@/lib/routines";

/** The person's own words for the alert a closed phone app shows when this routine's run finishes. */
export function RoutinePushLineField({ value, onChange, indented }: { value: string; onChange: (value: string) => void; indented?: boolean }) {
  const help = useId();
  return (
    <div className={cn(indented && "ml-8")}>
      <label className="block text-[12px] font-medium text-ink">
        {t("routines.pushLineLabel")}
        <input
          aria-describedby={help}
          value={value}
          onChange={(event) => onChange([...event.target.value].slice(0, ROUTINE_PUSH_LINE_MAX).join(""))}
          placeholder={t("routines.pushLinePlaceholder")}
          className="mt-1.5 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] font-normal text-ink outline-none placeholder:text-ink-tertiary focus:border-accent"
        />
      </label>
      <p id={help} className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">{t("routines.pushLineHelp")}</p>
    </div>
  );
}
