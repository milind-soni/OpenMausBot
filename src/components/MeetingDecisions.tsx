// Jev as a meeting's backup for picking who answers: its switch in Settings, and one tip after a meeting for a person
// who hasn't turned it on. Both say whose Jev it would be: their own key's, or their Cloud plan's.
import { useState } from "react";
import { Lightbulb } from "lucide-react";
import { t } from "@/lib/i18n";
import { endedMeetingThread } from "@/lib/meeting";
import { answerMeetingTip, meetingDecisionsView, meetingTipAnswered, type MeetingDecisionsView } from "@/lib/meeting-decisions";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { openKeySettings } from "./keys/key-focus";
import { useCloudPlan } from "./ProIntroduction";
import { SettingRow, Switch } from "./SettingsPrimitives";

const LINK = "cursor-pointer text-accent-text hover:underline";

function Offers({ view }: { view: MeetingDecisionsView }) {
  const dispatch = useStoreDispatch();
  const seePlans = () => dispatch(view.plans === "buy"
    ? { type: "openCloudAdd", source: "app_settings" }
    : { type: "toggleAppSettings", open: true, section: "cloudAccount" });
  return (
    <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
      <button type="button" data-testid="meeting-jev-key" className={LINK} onClick={() => dispatch(openKeySettings("jev"))}>{t("chat.helperSuggestion.addKey")}</button>
      {view.plans && <button type="button" data-testid="meeting-jev-plans" className={LINK} onClick={seePlans}>{t("pro.seePlans")}</button>}
      {view.signIn && <button type="button" data-testid="meeting-jev-sign-in" className={LINK} onClick={() => dispatch({ type: "openCloudAdd", source: "app_settings", signIn: true })}>{t("cloudAccount.signIn")}</button>}
    </span>
  );
}

export function MeetingDecisionsRow({ busy, onChange }: { busy: boolean; onChange: (on: boolean) => void }) {
  const config = useStoreSelector((state) => state.config);
  const view = meetingDecisionsView(config, useCloudPlan());
  if (!view) return null;
  const on = config?.decider?.meetings?.enabled === true;
  return (
    <div data-settings-block="meeting-decisions" className="contents">
      <SettingRow title={t("decider.meetings.title")} subtitle={t("decider.meetings.detail")}
        message={<><span role="status" data-testid="meeting-jev-status">{t(view.line)}</span>{view.addKey && <Offers view={view} />}</>}>
        <Switch
          data-testid="decider-job-meetingRouting"
          aria-label={t("decider.meetings.title")}
          checked={on}
          disabled={!view.ready || busy}
          onClick={() => { answerMeetingTip(); onChange(!on); }}
          className="cursor-pointer"
        />
      </SettingRow>
    </div>
  );
}

/** Under a meeting that has just ended, until it is answered once. Someone whose plan is still connecting, or who
 * switched their helper models off, has nothing to set up. */
export function MeetingJevTip({ threadId }: { threadId: string | undefined }) {
  const dispatch = useStoreDispatch();
  const config = useStoreSelector((state) => state.config);
  const view = meetingDecisionsView(config, useCloudPlan());
  const [answered, setAnswered] = useState(false);
  // Read again each time: the switch in Settings answers the tip as well.
  if (answered || meetingTipAnswered() || !threadId || endedMeetingThread() !== threadId) return null;
  // A Cloud's own page can't tell whether its plan has this, so it doesn't suggest it.
  if (view?.line === "decider.meetings.byCloud") return null;
  if (!view || !(view.ready || view.addKey) || config?.decider?.meetings?.enabled) return null;
  const answer = () => { answerMeetingTip(); setAnswered(true); };
  const setUp = () => {
    answer();
    dispatch({ type: "toggleAppSettings", open: true, section: "meetingDecisions" });
  };
  return (
    <aside data-testid="meeting-jev-tip" aria-label={t("chat.helperSuggestion.from")}
      className="mx-5 mb-2 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-hairline/50 bg-card px-3 py-2.5 text-[13px] leading-[18px]">
      <Lightbulb size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      <p dir="auto" className="min-w-[min(100%,14rem)] flex-1 text-ink">
        {t("decider.meetings.tip")} <span className="text-ink-secondary">{t(view.line)}</span>
      </p>
      <span className="flex items-center gap-2">
        <button type="button" className="ui-button" onClick={answer}>{t("chat.helperSuggestion.notNow")}</button>
        <button type="button" className="ui-button ui-button-primary" onClick={setUp}>{t("devicesPage.network.setUp")}</button>
      </span>
    </aside>
  );
}
