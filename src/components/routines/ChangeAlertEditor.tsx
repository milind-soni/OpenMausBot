import { useRef, useState } from "react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { changeAlertName, changeAlertPrompt } from "@/lib/change-alert";
import { t } from "@/lib/i18n";
import type { Routine, RoutineInput } from "@/lib/routines";
import { dayName } from "@/lib/schedule-label";
import { api, type Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { RoutineScheduleNote } from "../RoutineScheduleNote";
import { RoutineAudience } from "./ResultsDestination";

const DAYS = [0, 1, 2, 3, 4, 5, 6];

export default function ChangeAlertEditor({ bot, sources, onClose, onSaved }: {
  bot: Bot; sources: string[]; onClose: () => void; onSaved: (routine: Routine) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const team = useStoreSelector((s) => s.config?.team);
  const [selected, setSelected] = useState(sources);
  const [weekdays, setWeekdays] = useState(DAYS);
  const [time, setTime] = useState("09:00");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const canSave = !saving && selected.length > 0 && weekdays.length > 0 && Boolean(time);
  const close = () => { if (!saving) onClose(); };
  useModalDialog(dialog, close);

  async function save() {
    if (!canSave) return;
    setSaving(true);
    setFailed(false);
    const input: RoutineInput = {
      target: "bot", botId: bot.id, resultsThreadId: bot.threadId, runOn: "maus",
      name: changeAlertName(selected), prompt: changeAlertPrompt(selected),
      schedule: { type: "daily", weekdays, time }, sameConversation: true, enabled: true,
    };
    try {
      const { routine } = await api<{ routine: Routine }>("/api/routines", { method: "POST", body: JSON.stringify(input) });
      onSaved(routine);
    } catch {
      setFailed(true);
      setSaving(false);
    }
  }

  return (
    <div className="ui-scrim fixed inset-0 z-[60] flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={t("changeAlert.name")} tabIndex={-1} className="ui-modal flex max-h-full w-full max-w-[460px] flex-col text-ink shadow-2xl outline-none">
        <div className="space-y-5 overflow-y-auto p-5">
          <div>
            <h2 className="text-[20px] font-semibold tracking-[-0.01em]">{t("changeAlert.name")}</h2>
            <p className="mt-1 text-[13px] leading-5 text-ink-secondary">{t("changeAlert.help")}</p>
            <RoutineAudience team={team} bot={bot} value={bot.threadId} />
          </div>
          <fieldset disabled={saving} className="min-w-0">
            <legend className="mb-1 text-[13px] font-medium">{t("changeAlert.sources")}</legend>
            {sources.map((url) => <label key={url} className="flex cursor-pointer items-start gap-3 rounded-lg px-2 py-2 hover:bg-ink/[0.06]">
              <input type="checkbox" className="mt-1 shrink-0 accent-accent" checked={selected.includes(url)}
                onChange={(event) => setSelected(event.target.checked ? [...selected, url] : selected.filter((item) => item !== url))} />
              <span dir="ltr" className="min-w-0 break-all text-[13px] leading-5">{url}</span>
            </label>)}
          </fieldset>
          <fieldset disabled={saving} className="min-w-0 space-y-3">
            <legend className="text-[13px] font-medium">{t("routines.editor.when")}</legend>
            <div className="flex flex-wrap gap-1.5">{DAYS.map((day) => <button key={day} type="button" className="ui-pill justify-center px-2 aria-pressed:border-accent-border aria-pressed:bg-accent/15 aria-pressed:text-accent-text"
              aria-pressed={weekdays.includes(day)} onClick={() => setWeekdays(weekdays.includes(day) ? weekdays.filter((item) => item !== day) : [...weekdays, day].sort())}>{dayName(day)}</button>)}</div>
            <label className="flex items-center justify-between gap-2 text-[13px]">{t("routines.cron.time")}
              <input type="time" value={time} onChange={(event) => setTime(event.target.value)} className="rounded-lg border border-hairline bg-inset px-3 py-2 text-ink focus:border-accent" />
            </label>
            <RoutineScheduleNote />
          </fieldset>
          {failed && <p role="alert" className="text-[13px] text-danger">{t("changeAlert.failed")}</p>}
        </div>
        <div className="ui-modal-divider shrink-0" />
        <div className="flex shrink-0 flex-wrap justify-end gap-2 px-5 py-4">
          <button className="ui-button ui-button-md ui-button-ghost" disabled={saving} onClick={close}>{t("common.cancel")}</button>
          <button className="ui-button ui-button-md ui-button-primary" disabled={!canSave} onClick={() => void save()}>{t("changeAlert.start")}</button>
        </div>
      </div>
    </div>
  );
}
