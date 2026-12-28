import { t } from "@/lib/i18n";
import { Select } from "../Select";

/** The daily cap the routine's checks may set for the AI runs they start, 24 unless this routine raises it. */
export const AI_RUNS_PER_DAY_OPTIONS = [48, 96, 240, 720, 1_440];

/** A pick of a routine's own daily cap on the AI runs its checks start (routine-check-pacing.ts). Empty keeps the default. */
export function RoutineDailyAiRuns({ value, onChange }: {
  value: number | null;
  onChange: (value: number | null) => void;
}) {
  return (
    <>
      <label className="mt-3 flex flex-wrap items-center gap-2 text-[12px] text-ink">
        <span>{t("routines.aiRuns.label")}</span>
        <Select aria-label={t("routines.aiRuns.label")} value={value ?? ""} onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}>
          <option value="">{t("routines.aiRuns.default")}</option>
          {value !== null && !AI_RUNS_PER_DAY_OPTIONS.includes(value) && (
            <option value={value}>{t("routines.aiRuns.some", { count: value })}</option>
          )}
          {AI_RUNS_PER_DAY_OPTIONS.map((count) => <option key={count} value={count}>{t("routines.aiRuns.some", { count })}</option>)}
        </Select>
      </label>
      <div className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">{t("routines.aiRuns.help")}</div>
    </>
  );
}
