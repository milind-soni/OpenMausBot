import { durationLabel } from "@/lib/schedule-label";
import { t } from "@/lib/i18n";
import { Select } from "../Select";

const CATCH_UP_MAX_OPTIONS = [30, 60, 360, 1440, 10_080];

/** The presets, plus a limit the API accepted that is not one of them, so the select shows what will be saved. */
function catchUpMaxOptions(current: number | null): number[] {
  return current != null && !CATCH_UP_MAX_OPTIONS.includes(current) ? [...CATCH_UP_MAX_OPTIONS, current].sort((a, b) => a - b) : CATCH_UP_MAX_OPTIONS;
}

/** What a routine does about the runs it missed while nothing could start them, and how late one may still run. */
export function RoutineMisfireField({ misfire, catchUpMaxMinutes, onMisfire, onCatchUpMaxMinutes }: {
  misfire: "skip" | "catch_up";
  catchUpMaxMinutes: number | null;
  onMisfire: (next: "skip" | "catch_up") => void;
  onCatchUpMaxMinutes: (next: number | null) => void;
}) {
  return (
    <div className="mt-3">
      <label className="flex flex-wrap items-center gap-2 text-[12px] text-ink">
        <span>{t("routines.misfireLabel")}</span>
        <Select aria-label={t("routines.misfireLabel")} value={misfire} onChange={event => onMisfire(event.target.value === "skip" ? "skip" : "catch_up")}>
          <option value="catch_up">{t("routines.misfireCatchUp")}</option>
          <option value="skip">{t("routines.misfireSkip")}</option>
        </Select>
        {misfire === "catch_up" && <Select aria-label={t("routines.misfireMaxDelayLabel")} value={catchUpMaxMinutes ?? ""} onChange={event => onCatchUpMaxMinutes(event.target.value ? Number(event.target.value) : null)}>
          <option value="">{durationLabel(720)}</option>
          {catchUpMaxOptions(catchUpMaxMinutes).map((minutes) => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
        </Select>}
      </label>
      <p className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">{t(misfire === "skip" ? "routines.misfireSkipHelp" : "routines.misfireCatchUpHelp")}</p>
    </div>
  );
}
