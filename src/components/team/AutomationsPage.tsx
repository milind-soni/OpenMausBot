import {WeeklyResults} from "@/components/workflows/WeeklyResults";
import {WorkflowCopy} from "@/components/workflows/WorkflowCopy";
import { ExampleRun } from "@/components/workflows/ExampleRun";
import { useCallback, useEffect, useState } from "react";
import { CircleStop, Copy, Pause, Play, Plus, Trash2, Zap } from "lucide-react";

import { automationStatus, orderAutomations, runAwaitingAnswer, type Automation } from "@/lib/automations";
import type { CalendarCall } from "@/lib/calendar-calls";
import { t } from "@/lib/i18n";
import { automationLine, automationName, callLine } from "@/lib/team-automations";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, openBot, type Bot } from "@/state/store";
import { ROUTINE_RUNS_WINDOW_MS } from "@/state/routine-runs";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { deleteAutomation } from "../automations/actions";
import type { AutomationActions } from "../automations/app-actions";
import { WebhookReachNote } from "../automations/WebhookReachNote";
import { AutomationSheet } from "./AutomationSheet";
import { BotFace } from "./BotFace";
import { DeleteSheet } from "./DeleteSheet";
import { EmptyList, ListPage, ListRow, LoadingRows, useRowFocus } from "./ListPage";
import { HEADER_BUTTON, PRIMARY_BUTTON } from "./look";
import { NewAutomationSheet } from "./NewAutomationSheet";
import type { RowMenuItem } from "./RowMenu";
import { FailedLine, failureOf } from "./TeamPageRow";

type Leaving = { id: string; name: string; remove: () => Promise<string | void> };

const failedWords = (cause: unknown) => failureOf(cause, t("teamFiles.error.failed"), () => {}).text;

/** Everything the team's bots do on their own, in one list. `all` and `actions` are the Automations view's own. */
export function AutomationsPage({ all, actions }: { all: readonly Automation[]; actions: AutomationActions }) {
  const dispatch = useStoreDispatch();
  const bots = useStoreSelector((state) => state.bots), config = useStoreSelector((state) => state.config);
  const loading = useStoreSelector((state) => !state.hydrated || state.routinesLoadState === "loading"), failed = useStoreSelector((state) => state.routinesLoadState === "error");
  const focus = useStoreSelector((state) => state.routinesFocus);
  const admin = useOwnerOrAdmin() === true;
  const [openId, setOpenId] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const [unopened, setUnopened] = useState<{ id: string; text: string } | null>(null);
  const { calls, drop } = useCalls(admin);
  const list = orderAutomations(all);
  const focused = useRowFocus([...list.map((one) => one.id), ...calls.map((one) => one.id)]);
  useEffect(() => {
    if (focus?.routineId) setOpenId(focus.routineId);
    // The calendar takes the whole window and has its own way back; this list stands beside the sidebar.
    if (focus?.view === "calendar") dispatch({ type: "showRoutines", view: "list" });
  }, [focus, dispatch]);

  const botOf = (id: string | undefined) => bots.find((bot) => bot.id === id);
  const may = (automation: Automation, bot: Bot | undefined) => {
    const schedule = automation.kind === "schedule" && !automation.readOnly;
    return { change: schedule ? automation.mayChange !== false : admin && !automation.readOnly, run: schedule ? admin || bot?.yourAccess !== "view" : admin && !automation.readOnly };
  };
  const menuOf = (automation: Automation, bot: Bot | undefined): RowMenuItem[] => {
    const can = may(automation, bot), status = automationStatus(automation), waiting = status.fix === "answer" ? runAwaitingAnswer(automation.runs) : undefined;
    return [
      ...(can.run && !waiting ? [{ label: t("automations.runNow"), icon: <Zap size={16} />, onSelect: () => void actions.runNow(automation) }] : []),
      ...(can.change && waiting ? [{ label: t("teamAutomations.stopRun"), icon: <CircleStop size={16} />, onSelect: () => void actions.cancelRun(automation, waiting) }] : []),
      ...(can.change && status.state !== "done" ? [{ label: t(automation.enabled ? "automations.pause" : "automations.resume"), icon: automation.enabled ? <Pause size={16} /> : <Play size={16} />, onSelect: () => void actions.toggle(automation) }] : []),
      ...(can.change && automation.kind === "webhook" ? [{ label: t("automations.address.copy"), icon: <Copy size={16} />, onSelect: () => void actions.copyAddress(automation.id) }] : []),
      ...(can.change ? [{ label: t("common.delete"), icon: <Trash2 size={16} />, danger: true, onSelect: () => setLeaving({ id: automation.id, name: automationName(automation), remove: () => deleteAutomation(automation, dispatch).catch(failedWords) }) }] : []),
    ];
  };
  const openCall = (call: CalendarCall) => {
    const only = call.botIds.length === 1 ? botOf(call.botIds[0]) : undefined;
    if (only) return openBot(dispatch, only, false);
    setUnopened(null);
    void api(`/api/calendar-calls/${call.id}/room`, { method: "POST" }).then(({ group }) => {
      dispatch({ type: "groupPatched", group });
      dispatch({ type: "select", id: group.id });
    }).catch((cause: unknown) => setUnopened({ id: call.id, text: failedWords(cause) }));
  };

  const open = all.find((one) => one.id === openId), read = list.some((one) => one.kind === "schedule");
  const unreadable = config?.routinesUnreadable ? { text: t("routines.unreadable") } : failed && !read ? { text: t("teamApps.loadFailed"), again: () => void readAgain(dispatch) } : null;
  const waiting = loading && !read && !unreadable, rows = waiting ? 0 : list.length + calls.length, empty = !rows && !waiting && !unreadable;
  return (
    <ListPage data-automations-page={waiting ? "loading" : String(rows)} title={t("automations.title")}
      end={empty || waiting ? undefined : <button type="button" data-automations-new="" onClick={() => setMaking(true)} className={HEADER_BUTTON}><Plus size={16} aria-hidden="true" />{t("automations.new")}</button>}>
      <div ref={focused.list} className="flex flex-1 flex-col">
        {!waiting && !unreadable && <ExampleRun team/>}
        {!waiting && !unreadable && <WorkflowCopy/>}
        {rows>0 && !waiting && !unreadable && <WeeklyResults/>}
        <FailedLine failure={unreadable} className="pb-4" />
        {actions.error && !list.some((one) => actions.errorFor?.endsWith(`:${one.id}`)) && <FailedLine failure={{ text: actions.error }} className="pb-4" />}
        {waiting && <LoadingRows label={t("routines.loading")} />}
        {empty && <EmptyList line={t("automations.empty.title")}><button type="button" data-automations-new="" onClick={() => setMaking(true)} className={PRIMARY_BUTTON}>{t("automations.editor.new")}</button></EmptyList>}
        {rows > 0 && <ul aria-label={t("automations.title")} className="flex flex-col gap-1">
          {list.map((automation) => {
            const bot = botOf(automation.botId), { line, act } = automationLine(automation, bot, config);
            return <ListRow key={automation.id} data-automation={automation.id} face={bot ? <BotFace bot={bot} animated={false} /> : <span className="size-9 shrink-0" />} name={automationName(automation)}
              line={actions.copied === automation.id ? t("automations.address.copied") : line} warn={act} menu={menuOf(automation, bot)} onOpen={() => setOpenId(automation.id)}>
              {automation.kind === "webhook" && may(automation, bot).change && <WebhookReachNote className="ps-[57px] pe-12" />}
              {actions.error && actions.errorFor?.endsWith(`:${automation.id}`) && <FailedLine failure={{ text: actions.error }} className="ps-[57px]" />}
            </ListRow>;
          })}
          {calls.map((call) => {
            const bot = botOf(call.botIds[0]);
            return <ListRow key={call.id} data-automation-call={call.id} face={bot ? <BotFace bot={bot} animated={false} /> : <span className="size-9 shrink-0" />} name={call.name} line={callLine(call)} onOpen={() => openCall(call)}
              menu={[{ label: t("common.delete"), icon: <Trash2 size={16} />, danger: true, onSelect: () => setLeaving({ id: call.id, name: call.name, remove: () => drop(call.id) }) }]}>
              {unopened?.id === call.id && <FailedLine failure={unopened} className="ps-[57px]" />}
            </ListRow>;
          })}
        </ul>}
      </div>
      {open && <AutomationSheet key={open.id} automation={open} bot={botOf(open.botId)} mayChange={may(open, botOf(open.botId)).change} mayRun={may(open, botOf(open.botId)).run} actions={actions} onClose={() => setOpenId(null)} />}
      {making && <NewAutomationSheet onClose={() => setMaking(false)} />}
      {leaving && <DeleteSheet name={leaving.name} onClose={() => setLeaving(null)} onDelete={() => { focused.leaving(leaving.id); return leaving.remove(); }} />}
    </ListPage>
  );
}

async function readAgain(dispatch: ReturnType<typeof useStoreDispatch>) {
  const since = Date.now() - ROUTINE_RUNS_WINDOW_MS;
  const answer = await api(`/api/routines?since=${since}`).catch(() => null);
  if (answer) dispatch({ type: "routinesHydrated", routines: answer.routines, runs: answer.runs, since, runLimits: answer.runLimits });
}

/** Calls set for later in the calendar. Only an admin may read them, so nobody else asks. */
function useCalls(admin: boolean) {
  const [calls, setCalls] = useState<CalendarCall[]>([]);
  useEffect(() => {
    if (!admin) return;
    let shown = true;
    void api<{ calls?: CalendarCall[] }>("/api/calendar-calls").then((answer) => { if (shown) setCalls((answer.calls ?? []).filter((call) => call.nextRunAt !== null)); }, () => {});
    return () => { shown = false; };
  }, [admin]);
  const drop = useCallback((id: string) => api(`/api/calendar-calls/${id}`, { method: "DELETE" })
    .then(() => setCalls((shown) => shown.filter((call) => call.id !== id)), failedWords), []);
  return { calls, drop };
}
