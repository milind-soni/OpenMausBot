import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { plainWhen } from "@/lib/automations";
import type { RoutineSchedule } from "@/lib/routines";
import type { Repeat, WhenDraft } from "@/lib/team-automations";
import { Select } from "../Select";
import { FIELD, FIELD_LABEL } from "./look";

export const INPUT = cn(FIELD, "touch:text-[16px]");
export const TEXTAREA = cn(INPUT, "block h-auto touch:h-auto resize-none px-2.5 py-2 leading-[22px] touch:leading-[24px]");
export const PICK = "w-full [&_[data-look=select]]:h-9 [&_[data-look=select]]:py-0 [&_[data-look=select]]:ps-2.5 [&_[data-look=select]]:text-[15px] [&_[data-look=select]]:leading-5 [&_[data-look=select]]:border-ink/10 [&_[data-look=select]]:bg-app touch:[&_[data-look=select]]:h-11 touch:[&_[data-look=select]]:text-[16px]";

const PART = cn(INPUT, "w-auto min-w-0 grow [color-scheme:var(--code-color-scheme)]");

const CHOICES = { once: "routines.repeat.once", daily: "routines.repeat.daily", weekdays: "routines.schedule.everyWeekday", weekly: "routines.repeat.weekly" } as const;
/** 2023-01-01 was a Sunday, day 0 of a schedule's week. */
const dayName = (day: number) => new Date(2023, 0, 1 + day).toLocaleDateString(activeLocale(), { weekday: "long" });

/** When a schedule runs: how often, then the day where it needs one, and the time. */
export function WhenFields({ draft, kept, onChange }: { draft: WhenDraft; kept?: RoutineSchedule; onChange: (draft: WhenDraft) => void }) {
  const set = (part: Partial<WhenDraft>) => onChange({ ...draft, ...part });
  return (
    <div role="group" aria-label={t("routines.editor.when")}>
      <span aria-hidden="true" className={cn(FIELD_LABEL, "block")}>{t("routines.editor.when")}</span>
      <div className="mt-1 flex flex-wrap gap-2">
        <div className="min-w-0 grow-[3] basis-[132px]">
          <Select aria-label={t("routines.editor.repeat")} className={PICK} value={draft.repeat} onChange={(event) => set({ repeat: event.target.value as Repeat })}>
            {(draft.repeat === "kept" || (kept && kept.type !== "once" && kept.type !== "daily")) && kept && <option value="kept">{plainWhen(kept)}</option>}
            {(Object.keys(CHOICES) as Array<keyof typeof CHOICES>).map((repeat) => <option key={repeat} value={repeat}>{t(CHOICES[repeat])}</option>)}
          </Select>
        </div>
        {draft.repeat === "once" && <input type="date" aria-label={t("teamAutomations.date")} value={draft.date} onChange={(event) => set({ date: event.target.value })} className={cn(PART, "basis-[132px]")} />}
        {draft.repeat === "weekly" && <div className="min-w-0 grow basis-[128px]">
          <Select aria-label={t("teamAutomations.day")} className={PICK} value={String(draft.day)} onChange={(event) => set({ day: Number(event.target.value) })}>
            {[1, 2, 3, 4, 5, 6, 0].map((day) => <option key={day} value={String(day)}>{dayName(day)}</option>)}
          </Select>
        </div>}
        {draft.repeat !== "kept" && <input type="time" aria-label={t("teamAutomations.time")} value={draft.time} onChange={(event) => set({ time: event.target.value })} className={cn(PART, "basis-[92px] [&::-webkit-calendar-picker-indicator]:hidden")} />}
      </div>
    </div>
  );
}
