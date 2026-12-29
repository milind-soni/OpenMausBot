import { ArrowUpRight, LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import { MausAvatar } from "@/components/Avatar";
import { markGoalStarted } from "@/lib/onboarding";
import { openFeedThread, roomFeedShows } from "@/lib/room-feed";
import { t } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { goals, goalTeam, type Goal } from "@/lib/goal-roles";
import { newTeamAttempt, startGoal } from "./goal-team";

export function GoalPicker({ instance, onStarted, onSkip }: {
  instance: InstanceInfo;
  onStarted: (groupId: string) => void;
  onSkip: () => void;
}) {
  const dispatch = useStoreDispatch();
  const config = useStoreSelector((state) => state.config);
  const attempt = useRef<ReturnType<typeof newTeamAttempt> | null>(null);
  const busy = useRef(false);
  const [choice, setChoice] = useState<Goal | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const start = async (goal: Goal) => {
    if (busy.current) return;
    busy.current = true;
    setChoice(goal);
    setFailure(null);
    try {
      attempt.current ??= newTeamAttempt();
      const group = await startGoal(goal, instance, attempt.current, dispatch);
      markGoalStarted();
      onStarted(group.id);
      if (roomFeedShows(config, group)) dispatch(openFeedThread(group.id, group.threadId));
    } catch (error) {
      busy.current = false;
      setFailure(error instanceof Error ? error.message : t("onboarding.goals.failed"));
    }
  };

  return (
    <section data-goal-picker="" aria-labelledby="welcome-title" className="@container mx-auto flex min-h-full w-full max-w-[664px] flex-col items-center justify-center px-6 py-10 text-center text-ink">
      <MausAvatar size={56} color="chrome" label="" />
      <h1 id="welcome-title" className="mt-5 text-[28px] font-medium leading-[34px] tracking-[-0.02em]">{t("onboarding.goals.title")}</h1>
      <p className="mt-2 text-[14px] leading-5 text-ink-secondary">{t("onboarding.goals.hint")}</p>
      <div className="mt-7 grid w-full grid-cols-1 gap-3 @lg:grid-cols-2">
        {goals.map((goal) => (
          <button key={goal} type="button" data-goal={goal} disabled={choice !== null}
            onClick={() => void start(goal)}
            className="group flex min-w-0 flex-col rounded-2xl border border-hairline bg-menu p-5 text-start transition-colors enabled:hover:border-ink/30 enabled:hover:bg-ink/[0.03] enabled:active:bg-ink/[0.08] focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none">
            <span className="mb-3 flex w-full items-center gap-1" aria-hidden="true">
              {goalTeam(goal).map(({ name, color, body }) => <MausAvatar key={name} color={color} bodyId={body} material="matte" size={36} label="" />)}
              {choice === goal && !failure
                ? <LoaderCircle size={16} className="ms-auto animate-spin motion-reduce:animate-none" />
                : <ArrowUpRight size={16} className="ms-auto text-ink-tertiary group-hover:text-ink" />}
            </span>
            <span className="text-[15px] font-semibold leading-[22px]">{t(`onboarding.goals.${goal}.title`)}</span>
            <span className="mt-1 text-[13px] leading-[18px] text-ink-secondary">{t(`onboarding.goals.${goal}.hint`)}</span>
          </button>
        ))}
      </div>
      {failure && <p role="alert" className="mt-4 text-[13px] text-danger">{failure}</p>}
      <div className="mt-5 flex items-center gap-3">
        {failure && choice && <button type="button" className="ui-button ui-button-primary" onClick={() => void start(choice)}>{t("onboarding.goals.retry")}</button>}
        {choice && !failure
          ? <p className="text-[13px] text-ink-secondary" role="status">{t("onboarding.goals.starting", { names: goalTeam(choice).map(({ name }) => name).join(" & ") })}</p>
          : <button type="button" data-goal-skip="" className="ui-button ui-button-ghost text-ink-secondary" onClick={onSkip}>{t("onboarding.goals.skip")}</button>}
      </div>
    </section>
  );
}
