import { ExampleRun } from "./workflows/ExampleRun";
import { imeComposing } from "@/lib/send-key";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pause, Play, Plus, Search, Zap } from "lucide-react";

import { automationsFrom, automationSentence, automationStatus, capital, orderAutomations, runLine, statusLine, statusWord, type Automation } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isRoutineProblemRun, type RoutineRun, type RoutineRunStatusFilter } from "@/lib/routines";
import { saveWebhookCredential, webhookCredentialStore } from "@/lib/webhook-credentials";
import { botInDepartment, filterableDepartments, GENERAL_DEPARTMENT } from "@/lib/department-filter";
import { type Bot } from "@/state/store";
import { useBotsApartFromTurns } from "@/state/apart-from-turns";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useAppTriggers } from "@/lib/app-triggers";
import { useMinuteTick } from "@/lib/minute-tick";
import { useFeature } from "@/lib/use-feature";
import { useTeamShell } from "@/lib/team-shell";
import { AppEventEditor } from "./automations/AppEventEditor";
import { type AutomationActions, SET_ALL_BUSY, useAllAutomationActions } from "./automations/app-actions";
import { AutomationPanel } from "./automations/AutomationPanel";
import { AutomationsCalendar } from "./automations/AutomationsCalendar";
import { LimitWarnings } from "./automations/LimitWarnings";
import { KeepAwakeCloudLine, MissedRunsLine } from "./automations/MissedRunsLine";
import { NewAutomation, type SetUpKind } from "./automations/NewAutomation";
import { FolderChoice, FolderFilter, useAutomationFolders } from "./automations/Folders";
import { groupByBot, matchesSearch } from "./automations/list-groups";
import { FixButton, StatusMark } from "./automations/parts";
import { usePausedByAll } from "./automations/paused-by-all";
import { RoutineLogs } from "./routines/RoutineLogs";
import { RoutineEditor } from "./RoutineCalendarPage";
import { Select } from "./Select";
import { Switch } from "./SettingsPrimitives";
import { AutomationsPage } from "./team/AutomationsPage";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageActions, ToolPageHeader } from "./ToolPageShell";
import { UndoToast, useUndoToast } from "./UndoToast";
import { WebhookEditor } from "./WebhookTrigger";
import { schedulableBots, useTeamPeople } from "@/state/team-people";

const AutomationCanvas = lazy(() => import("./automations/canvas/AutomationCanvas"));

/** The bot filter earns its place only on a long list shared by several bots; the search box only on a long list. */
const FILTER_FROM = 9;
const NO_BOTS: Bot[] = [];

/** Automations: every schedule and every "when another app sends something", each as one plain sentence. */
export function TriggersPage({ onBack, onOpenRoom }: { onBack: () => void; onOpenRoom: (id: string) => void }) {
  const state = useStoreSelector((s) => ({
    routinesFocus: s.routinesFocus, routines: s.routines, webhooks: s.webhooks, routineRuns: s.routineRuns, routineRunsSince: s.routineRunsSince, sections: s.sections,
    teamMode: Boolean(s.config?.team), routinesUnreadable: s.config?.routinesUnreadable, routinesLoadState: s.routinesLoadState, hydrated: s.hydrated,
  }), sameFields), bots = useBotsApartFromTurns(), dispatch = useStoreDispatch();
  const actions = useAllAutomationActions(), shell = useTeamShell();
  useMinuteTick();
  const appTriggers = useAppTriggers();
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const focus = state.routinesFocus;
  const view = focus?.view === "calendar" ? "calendar" : "list";
  const [openId, setOpenId] = useState<string | null>(focus?.section !== "logs" && focus?.section !== "history" ? focus?.routineId ?? null : null);
  const [botFilter, setBotFilter] = useState(focus?.botId ?? "all");
  const [department, setDepartment] = useState("all");
  const [search, setSearch] = useState("");
  const [pinnedRunId, setPinnedRunId] = useState<string | undefined>();
  const [historyStatus, setHistoryStatus] = useState<RoutineRunStatusFilter>(focus?.runStatus ?? "all");
  const [newText, setNewText] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ kind: SetUpKind; id?: string; botId?: string } | null>(null);
  const canvasOn = useFeature("automationCanvas");
  const [canvasId, setCanvasId] = useState<string | null>(null);
  const routinesOnly = window.ogb?.remoteClient?.active === true;
  const visibleBots = bots.filter((bot) => !bot.hidden);
  // An editor reads each bot's threads, so while one is open the page follows every change to the bots.
  const editorBots = useStoreSelector((s) => editing ? s.bots : NO_BOTS).filter((bot) => !bot.hidden);
  const team = useTeamPeople();
  const botName = (botId: string) => bots.find((bot) => bot.id === botId)?.name ?? t("routines.unavailableBot");
  const botDepartment = (botId: string) => bots.find((bot) => bot.id === botId)?.section?.trim() || undefined;

  useEffect(() => {
    setBotFilter(focus?.botId ?? "all");
    // "Open" from a chat card or a notice names the automation: open its panel.
    if (focus?.routineId && focus.section !== "logs" && focus.section !== "history") setOpenId(focus.routineId);
    setHistoryStatus(focus?.runStatus ?? "all");
    setCanvasId(null);
  }, [focus]);
  useEffect(() => { backButtonRef.current?.focus({ preventScroll: true }); }, []);

  const all = useMemo(() => automationsFrom({ routines: state.routines, webhooks: routinesOnly ? [] : state.webhooks, appTriggers: appTriggers.triggers, runs: state.routineRuns, bots }),
    [state.routines, state.webhooks, appTriggers.triggers, state.routineRuns, bots, routinesOnly]);
  const folders = useAutomationFolders(all);
  const departments = filterableDepartments(bots, [...new Set([...(state.sections ?? []), ...bots.flatMap((bot) => bot.section ? [bot.section] : [])])]);
  const showDepartments = departments.names.length + (departments.hasGeneral ? 1 : 0) > 1;
  const activeDepartment = department === "all" || (department === GENERAL_DEPARTMENT ? departments.hasGeneral : departments.names.includes(department)) ? department : "all";
  useEffect(() => {
    if (activeDepartment === department) return;
    setDepartment("all");
    setBotFilter("all");
  }, [activeDepartment, department]);
  const inDepartment = (botId: string) => botInDepartment(bots.find((bot) => bot.id === botId), activeDepartment);
  const departmentBots = visibleBots.filter((bot) => botInDepartment(bot, activeDepartment));
  const showFilter = all.length >= FILTER_FROM && new Set(all.map((automation) => automation.botId)).size > 1;
  const showSearch = all.length >= FILTER_FROM;
  const query = showSearch ? search.trim() : "";
  const sentenceOf = (automation: Automation) => automationSentence(automation, botName(automation.botId));
  const listed = orderAutomations(all.filter((automation) => (!folders.active || folders.of(automation) === folders.active)
    && inDepartment(automation.botId) && (!showFilter || botFilter === "all" || automation.botId === botFilter)
    && matchesSearch(query, automation.name, sentenceOf(automation), botName(automation.botId), folders.of(automation))));
  const emptyShown = view === "list" && listed.length === 0 && !query && !state.routinesUnreadable && (all.length > 0 || (state.routinesLoadState !== "loading" && state.hydrated));
  const groups = groupByBot(listed, botName);
  const open = all.find((automation) => automation.id === openId) ?? null;
  const canvas = canvasOn ? all.find((automation) => automation.id === canvasId) ?? null : null;
  const history = focus?.section === "history";
  const openHistoryRun = (run: RoutineRun) => {
    const automation = all.find((candidate) => candidate.id === run.routineId);
    if (!automation) return;
    if (run.threadId) {
      if (isRoutineProblemRun(run) && !run.seenAt) dispatch({ type: "markRoutineRunSeen", runId: run.id });
      actions.openRun(automation, run);
    } else { setPinnedRunId(run.id); setOpenId(automation.id); }
  };
  const setAll = usePauseAll(view === "list" && !history && !canvas ? listed : [], all, JSON.stringify([activeDepartment, showFilter ? botFilter : "all", query, ...(folders.active ? [listed.map(item => item.id).sort()] : [])]), actions);
  const toggle = (automation: Automation) => {
    if (actions.busy) return;
    setAll.forget(automation.id);
    return actions.toggle(automation);
  };

  const editRoutine = editing?.kind === "schedule" ? state.routines.find((routine) => routine.id === editing.id) : undefined;
  const editWebhook = editing?.kind === "webhook" ? state.webhooks.find((webhook) => webhook.id === editing.id) : undefined;
  const editApp = editing?.kind === "app" ? appTriggers.triggers.find((trigger) => trigger.id === editing.id) : undefined;

  if (shell) return <AutomationsPage all={all} actions={actions} />;
  return (
    <ToolPage>
      <ToolPageHeader backLabel={t("automations.back")} onBack={onBack} backRef={backButtonRef} besideSidebar={view === "list"}>
          <h1 data-tour="automations-page" className={TOOL_PAGE_TITLE}>{t("automations.title")}</h1>
          <ToolPageActions>
            {showDepartments && !history && !canvas && (
              <Select size="sm" aria-label={t("automations.allDepartments")} value={activeDepartment} onChange={(event) => { setDepartment(event.target.value); setBotFilter("all"); }} className="max-w-[180px]">
                <option value="all">{t("automations.allDepartments")}</option>
                {departments.names.map((name) => <option key={name} value={name}>{name}</option>)}
                {departments.hasGeneral && <option value={GENERAL_DEPARTMENT}>{t("automations.generalDepartment")}</option>}
              </Select>
            )}
            {showFilter && view === "list" && !history && !canvas && (
              <Select size="sm" aria-label={t("automations.allBots")} value={botFilter} onChange={(event) => setBotFilter(event.target.value)} className="max-w-[180px]">
                <option value="all">{t("automations.allBots")}</option>
                {departmentBots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </Select>
            )}
            {setAll.offer && (
              <button type="button" className="ui-button ui-button-sm" data-automations-set-all="" disabled={actions.busy !== null} title={actions.busy ? t("common.busy") : undefined} onClick={() => void setAll.run()}>
                {setAll.offer === "pause" ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                {t(setAll.offer === "pause" ? "automations.pauseAll" : "automations.resumeAll")}
              </button>
            )}
            <div role="group" aria-label={t("automations.view")} className="flex items-center rounded-lg border border-hairline/50 bg-panel p-0.5">
              {(["list", "calendar"] as const).map((option) => (
                <button key={option} type="button" aria-pressed={!history && view === option} onClick={() => dispatch({ type: "showRoutines", view: option, botId: botFilter === "all" ? undefined : botFilter })}
                  className={cn("rounded-md px-3 py-1 text-[13px] font-medium", !history && view === option ? "bg-raised text-ink shadow-sm" : "text-ink-secondary hover:text-ink")}>
                  {option === "list" ? t("automations.list") : t("automations.calendar")}
                </button>
              ))}
            </div>
            {!emptyShown && <button type="button" data-automations-new onClick={() => setNewText("")} className="flex items-center gap-1.5 rounded-full bg-ink/[0.06] px-3.5 py-2 text-[13px] font-medium text-ink hover:bg-ink/[0.1]"><Plus size={15} aria-hidden="true" />{t("automations.new")}</button>}
          </ToolPageActions>
      </ToolPageHeader>

      <div className="relative flex min-h-0 flex-1">
        {canvas ? (
          <Suspense fallback={null}>
            <AutomationCanvas key={canvas.id} automation={canvas} automations={orderAutomations(all)} botName={botName} onBack={() => { setOpenId(canvas.id); setCanvasId(null); }} onOpen={setCanvasId} />
          </Suspense>
        ) : history ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-5xl px-4 pt-4 sm:px-6 sm:pt-6">
              <button type="button" onClick={() => dispatch({ type: "showRoutines", view: "list", botId: focus?.botId })} className="text-[12px] text-accent hover:underline">{t("automations.title")}</button>
            </div>
            <RoutineLogs key={focus?.nonce} runs={state.routineRunsSince == null ? state.routineRuns : state.routineRuns.filter((run) => run.scheduledFor >= state.routineRunsSince!)} bots={bots} loading={state.routinesLoadState === "loading" && state.routineRuns.length === 0} error={state.routinesLoadState === "error"}
              routineId={focus?.routineId} botId={focus?.botId} since={state.routineRunsSince} canOpen={(run) => all.some((candidate) => candidate.id === run.routineId)} status={historyStatus} onStatusChange={setHistoryStatus} onClearRoutine={() => dispatch({ type: "showRoutines", section: "history", botId: focus?.botId })} onClearBot={() => dispatch({ type: "showRoutines", section: "history" })} onOpen={openHistoryRun} />
          </div>
        ) : view === "calendar" ? <AutomationsCalendar botFilter={botFilter} department={activeDepartment} selectedAutomationId={openId} onOpenAutomation={setOpenId} onOpenRoom={onOpenRoom} /> : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
              <FolderFilter folders={folders} />
              <ExampleRun team={state.teamMode} {...(botFilter!=="all"?{botId:botFilter}:{})}/>
              <LimitWarnings botFilter={showFilter ? botFilter : "all"} />
              {state.routinesUnreadable && <div role="alert" className="mb-4 rounded-lg bg-danger/10 p-3 text-[12px] leading-relaxed text-danger" data-routines-unreadable="">{t("routines.unreadable")}</div>}
              {all.length === 0 && state.routinesUnreadable ? null : all.length === 0 && (!state.hydrated || state.routinesLoadState === "loading") ? (
                <p role="status" className="py-12 text-center text-[13px] text-ink-secondary">{t("routines.loading")}</p>
              ) : all.length === 0 ? (
                <section aria-label={t("automations.empty.title")} className="px-6 py-16 text-center">
                  <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-2xl bg-accent/10 text-accent"><Zap size={22} /></div>
                  <h2 className="text-[17px] font-semibold text-ink">{t("automations.empty.title")}</h2>
                  <button type="button" onClick={() => setNewText(t("automations.empty.example"))} className="mt-3 text-[14px] text-accent-text underline-offset-2 hover:underline">{t("automations.empty.try")}</button>
                  <div><button type="button" onClick={() => setNewText("")} className="mt-6 inline-flex items-center gap-2 rounded-full bg-accent px-4 py-2.5 text-[13px] font-medium text-accent-ink hover:brightness-110"><Plus size={15} />{t("automations.new")}</button></div>
                </section>
              ) : listed.length === 0 && !query ? (
                <section data-automations-filter-empty aria-label={t("automations.empty.title")} className="rounded-2xl border border-dashed border-hairline/60 px-6 py-12 text-center">
                  <p className="text-[14px] font-medium text-ink">
                    {activeDepartment !== "all" && activeDepartment !== GENERAL_DEPARTMENT
                      ? t("automations.departmentEmpty", { department: activeDepartment })
                      : t("automations.filterEmpty")}
                  </p>
                  <button type="button" onClick={() => setNewText("")} className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110"><Plus size={15} />{t("automations.new")}</button>
                </section>
              ) : (
                <>
                {showSearch && <label className="mb-3 flex h-9 items-center gap-2 rounded-lg bg-ink/[0.045] px-3 ring-[0.5px] ring-ink/[0.12] focus-within:ring-focus">
                  <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
                  <input type="search" dir="auto" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("automations.search")} aria-label={t("automations.search")} data-automations-search=""
                    onKeyDown={(event) => {
                      if (event.key !== "Escape" || !search) return;
                      event.stopPropagation();
                      if (imeComposing(event.nativeEvent)) return;
                      event.preventDefault();
                      setSearch("");
                    }}
                    className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary" />
                </label>}
                {showSearch && <div aria-live="polite">{listed.length === 0 && query && <p className="px-1 py-6 text-center text-[13px] text-ink-secondary [overflow-wrap:anywhere]" data-automations-no-match="">{t("automations.searchEmpty", { query })}</p>}</div>}
                {groups.map((group) => (
                <section key={group.botId} data-automation-group={group.botId} className="mt-5 first-of-type:mt-0">
                {groups.length > 1 && <h2 className="mb-2 px-1 text-[13px] font-semibold text-ink-secondary">{group.name} <span className="font-normal text-ink-tertiary">· {group.automations.length}</span></h2>}
                <ul aria-label={groups.length > 1 ? group.name : t("automations.title")} className="divide-y divide-hairline/30 overflow-hidden rounded-2xl border border-hairline/40 bg-card">
                  {group.automations.map((automation) => {
                    const status = automationStatus(automation);
                    const name = automation.name.trim();
                    const unseenProblem = automation.runs.find((run) => isRoutineProblemRun(run) && !run.seenAt);
                    const problemLine = unseenProblem && runLine(unseenProblem);
                    const dept = activeDepartment === "all" ? botDepartment(automation.botId) : undefined;
                    return (
                      <li key={automation.id} data-automation={automation.id} data-automation-status={status.state} className={cn("relative flex items-start gap-3 px-4 py-3.5", openId === automation.id && "bg-raised/60")}>
                        <StatusMark status={status} className="mt-[5px]" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <button type="button" onClick={() => setOpenId(automation.id)} className="block text-left text-[15px] font-medium leading-snug text-ink after:absolute after:inset-0 hover:text-accent-text">{name || sentenceOf(automation)}</button>
                            {dept && <span data-automation-department={dept} className="ui-chip border border-hairline text-ink-secondary">{dept}</span>}
                            <span data-automation-chip="" className={cn("ui-chip ml-auto shrink-0", status.state === "needs-you" ? "bg-warning/15 text-warning" : status.unfinished ? "bg-danger/10 text-danger" : "bg-ink/[0.06] text-ink-secondary")}>{statusWord(status)}</span>
                          </div>
                          {name && <div className="mt-0.5 text-[13px] text-ink-secondary">{sentenceOf(automation)}</div>}
                          {status.state === "needs-you"
                            ? <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px] text-warning">{status.reason}<FixButton automation={automation} status={status} actions={actions} onEdit={() => setEditing({ kind: automation.kind, id: automation.id })} className="relative z-10" /></div>
                            : <div className="mt-0.5 text-[12px] text-ink-tertiary">{capital(statusLine(automation, undefined, false))}</div>}
                          {status.state === "paused" && status.reason && <div data-automation-paused-reason="" className="mt-0.5 text-[12px] text-ink-secondary">{status.reason}</div>}
                          <FolderChoice folders={folders} item={automation} title={name || sentenceOf(automation)} />
                          {problemLine && <button type="button" data-automation-problem="" onClick={() => setOpenId(automation.id)} className="mt-1 flex items-baseline gap-2 text-left text-[13px] text-ink-secondary hover:text-ink">
                            {!status.unfinished && <span aria-hidden="true" className="size-2 shrink-0 self-center rounded-full bg-danger" />}
                            <span>{problemLine.when} {problemLine.mark} {problemLine.text}</span>
                          </button>}
                          {!!automation.noStartStreak && <div className="mt-1 text-[13px] text-warning" data-automation-no-start="">{t("routines.noStartStreak", { count: automation.noStartStreak })}</div>}
                          {!open && actions.error && actions.errorFor?.endsWith(`:${automation.id}`) && <p role="alert" className="mt-1 text-[12px] text-danger">{actions.error}</p>}
                        </div>
                        {!automation.readOnly && status.state !== "done" && <Switch checked={automation.enabled} disabled={actions.busy === `toggle:${automation.id}` || actions.busy === SET_ALL_BUSY} title={actions.busy ? t("common.busy") : undefined} aria-label={t("automations.toggle", { name: automation.name })} onClick={() => void toggle(automation)} className="relative z-10 mt-0.5 shrink-0" />}
                      </li>
                    );
                  })}
                </ul>
                </section>
                ))}
                </>
              )}
              {!open && actions.error && !listed.some((automation) => actions.errorFor?.endsWith(`:${automation.id}`)) && <p role="alert" className="mt-3 text-[12px] text-danger">{actions.error}</p>}
              <RoutineWakeBar cloudLine={<KeepAwakeCloudLine runs={state.routineRuns} routines={state.routines} bots={bots} />} />
              <MissedRunsLine runs={state.routineRuns} routines={state.routines} bots={bots} />
            </div>
          </div>
        )}
        {open && !canvas && (
          <div className="absolute inset-y-0 right-0 z-30 flex shadow-2xl lg:static lg:shadow-none">
            <AutomationPanel key={`${open.id}:${pinnedRunId ?? ""}`} pinnedRunId={pinnedRunId} automation={open} sentence={sentenceOf(open)} actions={{ ...actions, toggle }} onClose={() => { setOpenId(null); setPinnedRunId(undefined); }} onDeleted={() => { setOpenId(null); setPinnedRunId(undefined); }} onEdit={() => setEditing({ kind: open.kind, id: open.id })}
              {...(canvasOn ? { onCanvas: () => setCanvasId(open.id) } : {})} />
          </div>
        )}
      </div>

      {newText !== null && (
        <NewAutomation initialText={newText} preferredBotId={activeDepartment !== "all" ? departmentBots[0]?.id : undefined} onClose={() => setNewText(null)} onSetUpYourself={(kind, botId) => { setNewText(null); setEditing({ kind, botId }); }} onOpenAutomation={(id) => { setNewText(null); setOpenId(id); }} />
      )}
      {editing?.kind === "schedule" && !editRoutine?.readOnly && (editRoutine || !editing.id) && <RoutineEditor routine={editRoutine} bots={schedulableBots(editorBots, team, editRoutine?.botId)} initialBotId={editing.botId} plain onClose={() => setEditing(null)} />}
      {editing?.kind === "webhook" && (editWebhook || !editing.id) && (
        <WebhookEditor webhook={editWebhook} bots={editorBots} initialBotId={editing.botId} onClose={() => setEditing(null)} onCredential={async (credential, id) => { await saveWebhookCredential(webhookCredentialStore(), id, credential); setOpenId(id); }} />
      )}
      {editing?.kind === "app" && (editApp || !editing.id) && <AppEventEditor trigger={editApp} bots={editorBots} initialBotId={editing.botId} onClose={() => setEditing(null)} onSaved={(trigger) => setOpenId(trigger.id)} />}
      <UndoToast toast={setAll.toast} onDone={setAll.hideToast} />
    </ToolPage>
  );
}

/** "Pause all" turns off every automation on in the list shown, with Undo; "Resume all" then turns back on only the
 * ones it turned off and that are still off. One the person switches by hand is theirs again. Shown for two or more
 * automations with a switch. */
function usePauseAll(listed: readonly Automation[], everyAutomation: readonly Automation[], list: string, actions: AutomationActions) {
  const [pausedByAll, remember, latestPaused, forget] = usePausedByAll(list);
  const [toast, showToast] = useUndoToast();
  const latest = useRef({ everyAutomation, actions });
  latest.current = { everyAutomation, actions };
  const switchable = listed.filter((automation) => !automation.readOnly && automationStatus(automation).state !== "done");
  const toResume = switchable.filter((automation) => !automation.enabled && pausedByAll.includes(automation.id));
  const toPause = switchable.filter((automation) => automation.enabled);
  const offer = switchable.length < 2 ? null : toResume.length ? "resume" : toPause.length ? "pause" : null;

  const rememberPaused = (ids: readonly string[], previous: readonly string[]) => {
    const held = latest.current.everyAutomation
      .filter((automation) => !automation.enabled && previous.includes(automation.id) && automationStatus(automation).state !== "done")
      .map((automation) => automation.id);
    remember([...new Set([...held, ...ids])]);
  };
  /** Look across all automations so Undo still finds schedules hidden by a filter change. */
  const resume = async (ids: readonly string[]) => {
    const tracked = new Set(latestPaused().filter((id) => ids.includes(id)));
    const off = latest.current.everyAutomation.filter((automation) => !automation.enabled && tracked.has(automation.id) && automationStatus(automation).state !== "done");
    const writable = off.filter((automation) => !automation.readOnly);
    const resumed = await latest.current.actions.setAllEnabled(writable, true);
    rememberPaused([], latestPaused().filter((id) => !resumed.includes(id)));
    if (resumed.length === writable.length && off.length > writable.length) {
      const skipped = latest.current.everyAutomation.filter((automation) =>
        !automation.enabled && off.some((item) => item.readOnly && item.id === automation.id));
      if (skipped.length) latest.current.actions.setError([t("automations.status.paused"), ...skipped.map((item) => item.name)].join(" · "));
    }
  };
  const pause = async () => {
    const paused = await actions.setAllEnabled(toPause, false);
    if (!paused.length) return;
    rememberPaused(paused, latestPaused());
    showToast({
      text: paused.length === 1 ? t("automations.pausedAll.one") : t("automations.pausedAll.other", { count: paused.length }),
      undo: () => void resume(paused),
    });
  };
  return {
    offer,
    run: () => offer === "resume" ? resume(toResume.map((automation) => automation.id)) : pause(),
    forget,
    toast,
    hideToast: () => showToast(null),
  };
}

/** Nothing runs while a computer sleeps: the shell can keep it awake while bots work, and plugged in the hour before a run is due. */
function RoutineWakeBar({ cloudLine }: { cloudLine: ReactNode }) {
  const bridge = typeof window !== "undefined" ? window.ogb?.routines : undefined;
  const [state, setState] = useState<DesktopRoutineWake | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    const load = () => bridge.wakeState().then((next) => { if (!cancelled) setState(next); }).catch(() => {});
    const tick = () => { if (typeof document === "undefined" || document.visibilityState !== "hidden") void load(); };
    tick();
    const timer = window.setInterval(tick, 30_000);
    const onVisibility = () => { if (document.visibilityState === "visible") void load(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [bridge]);
  if (!bridge || !state) return null;
  return (
    <div className="mt-6 flex items-center justify-between gap-4 px-1 text-[12px] text-ink-secondary">
      <div className="min-w-0">
        <span>{t("automations.wake")}{state.keepAwake && state.onBattery ? ` ${t("automations.wakeBattery")}` : ""}</span>
        {cloudLine}
      </div>
      <Switch
        checked={state.keepAwake}
        disabled={busy}
        title={busy ? t("common.busy") : undefined}
        aria-label={t("automations.wake")}
        onClick={() => {
          setBusy(true);
          bridge.keepAwake(!state.keepAwake).then(setState).catch(() => {}).finally(() => setBusy(false));
        }}
        className="shrink-0 disabled:cursor-wait disabled:opacity-50"
      />
    </div>
  );
}
