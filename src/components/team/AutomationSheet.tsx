import {WorkflowCopy} from "@/components/workflows/WorkflowCopy";
import { OutcomeRow } from "@/components/workflows/OutcomeRow";
import { useEffect, useState, type ReactNode } from "react";

import { automationStatus, isDue, runLine, type Automation } from "@/lib/automations";
import { appTriggerApi } from "@/lib/app-triggers";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { routineHeldNote } from "@/lib/routine-display";
import { isCountedSkip, isRoutineProblemRun, type RoutineRun } from "@/lib/routines";
import { automationHold, automationName, automationWhen, draftSchedule, whenDraft } from "@/lib/team-automations";
import { api, type Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useAccountChoices } from "../automations/account-choices";
import type { AutomationActions } from "../automations/app-actions";
import { useFix } from "../automations/parts";
import { RoutineAudience } from "../routines/ResultsDestination";
import { Select } from "../Select";
import { BotFace } from "./BotFace";
import { FIELD_LABEL, ROW_LINE, ROW_NAME } from "./look";
import { Sheet } from "./Sheet";
import { FailedLine, failureOf } from "./TeamPageRow";
import { INPUT, PICK, TEXTAREA, WhenFields } from "./WhenFields";
import { accountTitle } from "../../../shared/connector-account-link";

export const AUDIENCE = "mt-0 gap-1.5 ps-2 text-[13px] leading-5 text-ink-secondary";
const RUNS_SHOWN = 4; // Keep all four cycles needed for weekly review accessible.

export const Problem = ({ children }: { children: ReactNode }) => (children ? <p role="alert" className="ps-2 text-[14px] leading-5 text-danger">{children}</p> : null);

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block"><span className={cn(FIELD_LABEL, "mb-1 block")}>{label}</span>{children}</label>;
}

/** One automation: what it does and when, as fields for whoever may change it and as words for whoever may not, then its
 * last runs. */
export function AutomationSheet({ automation, bot, mayChange, mayRun, actions, onClose }: {
  automation: Automation;
  bot: Bot | undefined;
  mayChange: boolean;
  mayRun: boolean;
  actions: AutomationActions;
  onClose: () => void;
}) {
  const dispatch = useStoreDispatch();
  const config = useStoreSelector((state) => state.config);
  const routine = useStoreSelector((state) => state.routines.find((one) => one.id === automation.id));
  const [name, setName] = useState(automation.name);
  const [instructions, setInstructions] = useState(automation.instructions);
  const [draft, setDraft] = useState(() => whenDraft(automation.schedule));
  const { accounts, unread } = useAccountChoices(mayChange ? automation.appTrigger : undefined);
  const [account, setAccount] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [unseen] = useState(() => new Set(automation.runs.filter((run) => isRoutineProblemRun(run) && !run.seenAt).map((run) => run.id)));
  useEffect(() => {
    for (const run of automation.runs) if (isRoutineProblemRun(run) && !run.seenAt) dispatch({ type: "markRoutineRunSeen", runId: run.id });
  }, [automation.runs, dispatch]);

  const status = automationStatus(automation);
  const fix = useFix(actions)(automation, status);
  const fixable = fix && (status.fix !== "run" || mayRun) ? fix : null;
  const why = status.reason ?? (routine && routineHeldNote(routine)) ?? automationHold(automation, bot, config);
  const whenChanged = automation.schedule !== undefined && JSON.stringify(draft) !== JSON.stringify(whenDraft(automation.schedule));
  const schedule = whenChanged ? draftSchedule(draft, automation.schedule) : undefined;
  const changes = {
    ...(name.trim() !== automation.name.trim() ? { name: name.trim() } : {}),
    ...(instructions.trim() !== automation.instructions.trim() ? { prompt: instructions.trim() } : {}),
    ...(schedule ? { schedule, ...(automation.enabled || status.state === "paused" ? {} : { enabled: true }) } : {}),
    ...(account && account !== automation.appTrigger?.accountId ? { account } : {}),
  };
  const save = () => {
    if (!Object.keys(changes).length) return onClose();
    setBusy(true);
    setProblem("");
    const written = automation.kind === "app" ? appTriggerApi.update(automation.id, changes)
      : api(`/api/${automation.kind === "schedule" ? "routines" : "webhooks"}/${automation.id}`, { method: "PATCH", body: JSON.stringify(changes) })
        .then((answer) => dispatch(automation.kind === "schedule" ? { type: "routinePatched", routine: answer.routine } : { type: "webhookPatched", webhook: answer.webhook }));
    void written.then(onClose, (cause: unknown) => { setBusy(false); setProblem(failureOf(cause, t("share.failed"), save).text); });
  };
  const runs = automation.runs.filter((run) => !isCountedSkip(run)).filter((run, at) => at < RUNS_SHOWN || unseen.has(run.id));

  return (
    <Sheet title={automationName(automation)} onClose={onClose} data={{ "data-automation-sheet": automation.id }}
      action={mayChange ? { label: t("common.save"), onPress: save, disabled: busy || !name.trim() || !instructions.trim() || schedule === null } : undefined}>
      <div className="flex flex-col gap-5">
        {bot && <div className="flex items-center gap-3 px-2">
          <BotFace bot={bot} animated={false} label="" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span dir="auto" title={bot.name} className={ROW_NAME}>{bot.name}</span>
            {!(mayChange && automation.schedule) && !isDue(automation) && <span className={cn(ROW_LINE, "whitespace-normal")}>{automationWhen(automation)}</span>}
          </span>
        </div>}
        {why && <p data-automation-reason="" className="text-pretty px-2 text-[15px] leading-[22px] text-ink">{why}{fixable && <>{" "}
          <button type="button" onClick={() => { onClose(); fixable.run(); }} className="rounded underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-focus touch:min-h-10">{fixable.label}</button></>}</p>}
        {mayChange ? <>
          <Field label={t("teamAutomations.name")}><input dir="auto" value={name} onChange={(event) => setName(event.target.value)} className={INPUT} /></Field>
          <Field label={t("automations.editor.app.what")}><textarea dir="auto" rows={3} value={instructions} onChange={(event) => setInstructions(event.target.value)} className={TEXTAREA} /></Field>
          {automation.schedule && <WhenFields draft={draft} kept={automation.schedule} onChange={setDraft} />}
          {accounts.length > 1 && <Field label={t("automations.editor.appEvent.account")}>
            <Select aria-label={t("automations.editor.appEvent.account")} className={PICK} value={account || automation.appTrigger?.accountId} onChange={(event) => setAccount(event.target.value)}>
              {accounts.map((one) => <option key={one.id} value={one.id}>{accountTitle(one, accounts)}</option>)}
            </Select>
          </Field>}
          <FailedLine failure={unread} />
        </> : <p dir="auto" className="whitespace-pre-wrap px-2 text-[15px] leading-[22px] text-ink [overflow-wrap:anywhere]">{automation.instructions.trim()}</p>}
        {routine && !routine.groupId && <RoutineAudience team={config?.team} bot={bot} value={routine.resultsThreadId} madeIn={routine.sourceThreadId} className={AUDIENCE} />}
        {routine && <WorkflowCopy routineId={routine.id}/> }
        <Problem>{schedule === null ? t("teamAutomations.past") : problem}</Problem>
        {runs.length > 0 && <section aria-label={t("automations.panel.recent")}>
          <h3 className={cn(FIELD_LABEL, "font-normal")}>{t("automations.panel.recent")}</h3>
          <ul className="mt-1 flex flex-col">
            {runs.map((run) => <li key={run.id}><Run run={run} onOpen={run.threadId ? () => { onClose(); actions.openRun(automation, run); } : undefined} />{run.status === "completed" && <OutcomeRow origin={{ kind: "routine", routineId: run.routineId }} runId={run.id} />}</li>)}
          </ul>
        </section>}
      </div>
    </Sheet>
  );
}

function Run({ run, onOpen }: { run: RoutineRun; onOpen?: () => void }) {
  const { when, text } = runLine(run);
  const inside = <>
    <span dir="auto" title={text} className={cn(ROW_NAME, "min-w-0 flex-1")}>{text}</span>
    <span className="shrink-0 text-[13px] leading-5 text-ink-tertiary">{when}</span>
  </>;
  const look = "flex h-9 w-full items-center gap-3 rounded-xl px-2 text-start outline-none touch:h-11";
  return onOpen
    ? <button type="button" data-automation-run={run.id} onClick={onOpen} className={cn(look, "hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:outline-focus")}>{inside}</button>
    : <div data-automation-run={run.id} className={look}>{inside}</div>;
}
