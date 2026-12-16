import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowUpRight, Bot, CheckCircle2, ChevronRight, Circle, CircleAlert, FileText, Plus, Search, Sparkles, X } from "lucide-react";
import { TeamDeliverable, TeamDownload } from "./TeamDeliverable";
import type { BoardFileRef, BoardItem, BoardItemCreateBody, BoardItemPatchBody, BoardItemResponse } from "../../shared/board";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { openExternalLink, teamAdminPage } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { groupDisplayName } from "@/lib/group-name";
import { t, intlLocale } from "@/lib/i18n";
import { workStatus } from "@/lib/room-work";
import { isPending, late, needsAttention, needsOwner, TEAM_HOME, type TeamView } from "@/lib/team-home";
import { useShowThreads } from "@/lib/thread-preferences";
import { api, ApiError } from "@/state/api";
import { openThread } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useStoreRef } from "@/state/store-ref";
import { useTeamPeople } from "@/state/team-people";
import { useRoomWork } from "./room-feed/use-room-work";
import { useRelativeNow } from "./SidebarThreadRow";
import { TeamAssignment, control, option, primary, type FormMode } from "./TeamAssignment";

const tabs = ["recent", "mine", "attention", "decisions", "finished"] as const;
const modes = ["assign", "decision", "catch"] as const;
const date = (at: number) => new Date(at).toLocaleDateString(intlLocale(), { month: "short", day: "numeric" });
const icon = "ui-icon-button size-9 shrink-0 hover:bg-raised max-md:size-11";

export function TeamHomeHost() {
  const [view, setView] = useState<TeamView>();
  useEffect(() => {
    const show = (event: Event) => setView((event as CustomEvent<TeamView>).detail);
    window.addEventListener(TEAM_HOME, show);
    return () => window.removeEventListener(TEAM_HOME, show);
  }, []);
  const [refresh, setRefresh] = useState(0);
  return view ? <Workspace key={refresh} view={view} close={() => setView(undefined)} retry={() => setRefresh(refresh + 1)} /> : null;
}

function Result({ text }: { text: string }) {
  return <p className="whitespace-pre-wrap text-[14px] leading-5 [overflow-wrap:anywhere]" dir="auto">
    {text.split(/(https:\/\/[^\s<>"]+)/g).map((part, i) => i % 2 === 0 ? part :
      <button key={i} type="button" className="text-start underline underline-offset-2 [overflow-wrap:anywhere]" onClick={() => void openExternalLink(part)}>{part}</button>)}
  </p>;
}

function WorkActions({ item, you, manage, busy, patch, reassign }: {
  item: BoardItem; you: string | null; manage: boolean; busy: boolean;
  patch: (body: BoardItemPatchBody) => void; reassign: () => void;
}) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<BoardFileRef>();
  const flow = item.handoff;
  const reviewing = item.state === "ready" && flow?.phase === "review";
  const mine = flow && item.state === "ready" && !reviewing && item.forPerson?.key === you;
  const act = (action: BoardItemPatchBody["action"], result?: string) => patch({ action, expectedAt: item.updatedAt, result, file });
  if (item.decision) return null;
  return <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
    {(mine || (reviewing && manage)) && <>
      <textarea rows={3} className={control} maxLength={2000} value={text} onChange={e => setText(e.target.value)}
        aria-label={t(reviewing ? "home.feedback" : "home.output")} placeholder={t(reviewing ? "home.feedback" : "home.output")} />
      {mine && <TeamDeliverable file={file} change={setFile} />}
      <div className="flex flex-wrap gap-2">
        {reviewing ? <>
          <button className={primary} disabled={Boolean(text.trim())} onClick={() => act("approve")}>{t("home.approve")}</button>
          <button className={option} disabled={!text.trim()} onClick={() => act("return", text)}>{t("home.again")}</button>
        </> : <>
          {flow?.phase !== "accepted" && <button className={option} onClick={() => act("accept")}>{t("home.accept")}</button>}
          <button className={primary} disabled={!text.trim() && !file} onClick={() => act("submit", text.trim() || file?.path)}>{t(flow?.review ? "home.submit" : "home.finish")}</button>
        </>}
      </div>
    </>}
    {manage && <div className="flex flex-wrap gap-1 border-t border-hairline pt-3">
      {!reviewing && ["waiting", "ready", "failed", "cancelled"].includes(item.state) && <button className={option} onClick={reassign}>{t("home.reassign")}</button>}
      {isPending(item) ? <button className={option + " text-ink-secondary"} onClick={() => { if (window.confirm(t("home.confirm"))) act("cancel"); }}>{t("home.stop")}</button>
        : <button className={option} onClick={() => act("reopen")}>{t("home.reopen")}</button>}
    </div>}
  </fieldset>;
}

function Workspace({ view, close, retry }: { view: TeamView; close: () => void; retry: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  useModalDialog(dialog, () => { if (!busy) close(); });
  const [error, setError] = useState("");
  const [tab, setTab] = useState<typeof tabs[number]>("recent");
  const [search, setSearch] = useState("");
  const [groupId, setGroupId] = useState(view.groupId ?? "");
  const [thread, setThread] = useState(view.threadId);
  const [mode, setMode] = useState<FormMode | undefined>(view.text !== undefined ? "assign" : undefined);
  const [source, setSource] = useState(view.text);
  const [base, setBase] = useState<BoardItem>();
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const people = useTeamPeople();
  const team = useStoreSelector(state => state.config?.team);
  const admin = people?.admin ? teamAdminPage(team) : null;
  const groups = useStoreSelector(state => state.groups).filter(g => !g.dm);
  const bots = useStoreSelector(state => state.bots);
  const { byThread, you, failed } = useRoomWork("*");
  const now = useRelativeNow();
  const all = [...byThread.values()].filter(item => groups.some(group => group.id === item.groupId)).sort((a, b) => b.updatedAt - a.updatedAt);
  const selected = all.find(item => item.threadId === thread);
  const room = (item: BoardItem) => groups.find(g => g.id === item.groupId)!;
  const botName = (id: string) => bots.find(bot => bot.id === id)?.name;
  const owner = (item: BoardItem) => item.forPerson?.name ?? botName(item.holder?.botId ?? item.forBotId ?? "") ?? item.forDepartment;
  const status = (item: BoardItem) => {
    if (item.state === "ready" && item.handoff?.phase === "accepted") return t("home.accepted");
    if (item.state === "ready" && item.handoff?.phase === "returned") return t("home.returned");
    if (needsOwner(item)) return t("home.unassigned");
    return workStatus(item, you, botName, byThread)?.label ?? t("home.cancelled");
  };
  const scoped = all.filter(item => !groupId || item.groupId === groupId);
  const urgent = scoped.filter(item => needsAttention(item, now));
  const done = scoped.filter(item => !item.decision && item.state === "done");
  const rows = (tab === "attention" ? urgent : tab === "finished" ? done :
    tab === "decisions" ? scoped.filter(item => item.decision) :
    tab === "mine" ? scoped.filter(item => isPending(item) && (item.forPerson?.key === you || item.question?.person === you || item.createdBy.id === you)) : scoped)
    .filter(item => [item.title, item.result, owner(item), item.createdBy.name, groupDisplayName(room(item))].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const command = async (body: BoardItemCreateBody | BoardItemPatchBody) => {
    if (busy) return;
    const creating = "groupId" in body;
    setBusy(true); setError("");
    try {
      const { item } = await api<BoardItemResponse>("/api/board/items" + (creating ? "" : "/" + thread), {
        method: creating ? "POST" : "PATCH", body: JSON.stringify(body),
      });
      setThread(item.threadId); setMode(undefined); setSource(undefined); setBase(undefined);
      if (creating) { setTab("recent"); setSearch(""); setGroupId(""); }
    } catch (reason) {
      setError(reason instanceof ApiError && reason.status === 409 && reason.body?.code !== "board_file_changed" ? t("home.stale") : reason instanceof Error ? reason.message : t("home.failed"));
    } finally { setBusy(false); }
  };
  const back = () => {
    setError(""); setBase(undefined);
    if (mode) { setMode(undefined); setSource(undefined); } else setThread(undefined);
  };
  const navigate = (item: BoardItem) => {
    if (openThread(store.dispatch, { botId: item.groupId, threadId: item.threadId }, store.state(), showThreads)) close();
  };
  const last = selected?.handoff?.deliveries.at(-1);
  const manage = people?.admin || (selected?.createdBy.kind === "person" && selected.createdBy.id === you);
  const writable = selected && !room(selected).memberIds.some(id => bots.some(bot => bot.id === id && bot.yourAccess === "view"));
  const groupOptions = groups.map(group => <option key={group.id} value={group.id}>{groupDisplayName(group)}</option>);
  return createPortal(<div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-5">
    <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="team-home-title" data-team-home=""
      className="ui-modal flex max-h-[calc(100dvh-2rem)] w-full max-w-[680px] flex-col overflow-hidden text-ink outline-none">
      <header className="flex min-h-16 shrink-0 items-center gap-2 border-b border-hairline px-4">
        {(thread || mode) && <button className={icon} aria-label={t("home.back")} disabled={busy} onClick={back}><ArrowLeft size={18} className="rtl:rotate-180" /></button>}
        <h2 id="team-home-title" className="min-w-0 flex-1 truncate text-[16px] font-semibold">{mode ? t(mode === "reassign" ? "home.reassign" : "home.new") : t(thread ? "home.details" : "home.title")}</h2>
        {!mode && !thread && <>
          <button className={option} title={t("home.catch")} aria-label={t("home.catch")} onClick={() => setMode("catch")}><Sparkles size={16} /><span className="max-sm:hidden">{t("home.catch")}</span></button>
          <button className={primary} aria-label={t("home.new")} onClick={() => setMode("assign")}><Plus size={16} /><span className="max-sm:hidden">{t("home.new")}</span></button>
        </>}
        <button className={icon} aria-label={t("common.close")} disabled={busy} onClick={close}><X size={18} /></button>
      </header>
      <div key={mode === "decision" ? "assign" : mode ?? thread ?? "list"} className="min-h-0 overflow-y-auto overscroll-contain p-4 text-[14px] sm:p-5">
        {failed ? <p role="alert">{t("home.failed")} <button className={option} onClick={retry}>{t("home.retry")}</button></p> :
        !you ? <p role="status">{t("home.loading")}</p> :
        mode ? <>
          {mode !== "reassign" && <div className="mb-4 flex flex-wrap gap-1">
            {modes.filter(m => !source || m !== "catch").map(m => <button key={m} aria-pressed={mode === m} disabled={busy}
              className={cn(option, m === mode ? "bg-raised" : "text-ink-secondary")} onClick={() => { setMode(m); setError(""); }}>{t(`home.${m}`)}</button>)}
          </div>}
          <TeamAssignment mode={mode} groups={groups} initialGroup={groupId} items={all} initialText={source} current={base} busy={busy} send={command} />
        </> : thread ? !selected ? <p>{t("home.unavailable")}</p> :
        <div className="flex flex-col gap-4">
          <div>
            <p className="text-[13px] text-ink-secondary">{groupDisplayName(room(selected))} · {t("home.by", { name: selected.createdBy.name })}</p>
            <h3 dir="auto" className="mt-1 text-[18px] font-semibold [overflow-wrap:anywhere]">{selected.title}</h3>
            <p className="mt-1 text-[14px]">{[status(selected), owner(selected), selected.handoff?.dueAt && date(selected.handoff.dueAt)].filter(Boolean).join(" · ")}</p>
          </div>
          {selected.question && <Result text={selected.question.text} />}
          {selected.needs.map(key => byThread.get(key)).map(item => item && <button key={item.threadId} className="text-start underline" onClick={() => setThread(item.threadId)}>{t("home.need", { title: item.title })} · {status(item)}</button>)}
          {(last || selected.result) && <div className="space-y-2 rounded-xl bg-inset p-3">
            {last && <div className="text-[13px] text-ink-secondary">{botName(last.by) ?? last.by} · {date(last.at)}</div>}
            <Result text={selected.result || last?.text || ""} />
            {last?.file && <TeamDownload file={last.file} />}
            {last?.reviewer && <p className="text-[13px] font-medium">{t("home.reviewed", { name: last.reviewer })}</p>}
            {last?.feedback && <Result text={last.feedback} />}
          </div>}
          {(selected.handoff?.deliveries.length ?? 0) > 1 && <details><summary className="cursor-pointer">{t("home.history")}</summary>
            {selected.handoff?.deliveries.slice(0, -1).map(d => <div key={d.at} className="mt-2 border-s-2 border-hairline ps-3">
              <p className="text-[13px] text-ink-secondary">{botName(d.by) ?? d.by} · {date(d.at)}</p><Result text={d.text} />
              {d.file && <TeamDownload file={d.file} />}
              {d.reviewer && <p className="mt-1 font-medium">{d.reviewer}</p>}{d.feedback && <Result text={d.feedback} />}
            </div>)}</details>}
          <button className={option + " self-start bg-raised"} onClick={() => navigate(selected)}>{t("home.reply")}<ArrowUpRight size={16} /></button>
          {writable && <WorkActions key={selected.threadId + (selected.handoff?.phase === "review" ? "review" : "work") + selected.handoff?.deliveries.length} item={selected} you={you} manage={Boolean(manage)} busy={busy} patch={command}
            reassign={() => { setBase(selected); setMode("reassign"); }} />}
        </div> : <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink-secondary">
            <span>{t("home.activeCount", { count: scoped.filter(isPending).length })}</span>
            <button className={cn("hover:underline", urgent.length && "font-medium text-ink")} onClick={() => setTab("attention")}>{t("home.attention")} · {urgent.length}</button>
            <button className="hover:underline" onClick={() => setTab("finished")}>{t("home.doneCount", { count: done.length })}</button>
            {admin && <button className="ms-auto inline-flex items-center gap-1 hover:underline" onClick={() => void openExternalLink(admin)}>{t("home.admin")}<ArrowUpRight size={14} /></button>}
          </div>
          <div className="mt-4 flex gap-2">
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-hairline bg-inset px-3 focus-within:border-focus">
              <Search className="shrink-0 text-ink-secondary" size={16} /><input type="search" className="min-w-0 flex-1 bg-transparent outline-none" aria-label={t("home.search")} placeholder={t("home.search")} value={search} onChange={e => setSearch(e.target.value)} />
            </label>
            <select aria-label={t("home.filter")} className={control + " max-w-[40%]"} value={groupId} onChange={e => setGroupId(e.target.value)}><option value="">{t("home.all")}</option>{groupOptions}</select>
          </div>
          <div className="my-3 flex flex-wrap gap-1">
            {tabs.map(key => <button key={key} className={cn(option, key === tab ? "bg-raised" : "text-ink-secondary")} aria-pressed={key === tab} onClick={() => setTab(key)}>{t(`home.${key}`)}</button>)}
          </div>
          {!rows.length && <div className="px-3 py-10 text-center">
            <p className="font-medium">{t(all.length ? "home.clear" : "home.empty")}</p>
            {!all.length && <p className="mt-1 text-ink-secondary">{t("home.emptyHint")}</p>}
          </div>}
          <ul className="divide-y divide-hairline">
            {rows.map(item => {
              const overdue = late(item, now);
              const Icon = item.decision ? FileText : item.state === "done" ? CheckCircle2 : needsAttention(item, now) ? CircleAlert : item.holder ? Bot : Circle;
              return <li key={item.threadId}>
                <button className="flex w-full items-center gap-3 rounded-lg px-2 py-3 text-start hover:bg-raised" onClick={() => setThread(item.threadId)}>
                  <Icon size={18} className={cn("shrink-0", overdue || item.state === "failed" ? "text-danger" : "text-ink-secondary")} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-medium" dir="auto">{item.title}</span>
                    <span className="mt-0.5 line-clamp-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">{[groupDisplayName(room(item)), owner(item) && status(item).includes(owner(item)!) ? undefined : owner(item) ?? item.createdBy.name, status(item)].filter(Boolean).join(" · ")}</span>
                  </span>
                  <span className={cn("shrink-0 text-[12px]", overdue ? "font-medium text-danger" : "text-ink-secondary")}>
                    {overdue && <span className="block">{t("home.overdue")}</span>}{date(isPending(item) && item.handoff?.dueAt || item.updatedAt)}
                  </span><ChevronRight size={15} className="shrink-0 text-ink-tertiary rtl:rotate-180" />
                </button>
              </li>;
            })}
          </ul>
        </>}
        {error && <p className="mt-3 text-[14px] text-danger" role="alert">{error}</p>}
      </div>
    </div>
  </div>, document.body);
}
