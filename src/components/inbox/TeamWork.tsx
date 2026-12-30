import {FindingPreview} from "@/components/workflows/FindingPreview";
import { RepeatSummary } from "@/components/workflows/RepeatSummary";
import { TeachResult } from "@/components/workflows/TeachResult";
import { OutcomeRow } from "@/components/workflows/OutcomeRow";
import { useRef, useState } from "react";
import { closeInbox, readInboxLine, selectInboxWork, type TeamWorkView } from "@/state/inbox";
import { ArrowLeft, ArrowUpRight, Bot, CheckCircle2, Circle, CircleAlert, FileText, Plus, Search, Sparkles } from "lucide-react";
import { PersonFace } from "../TeamOwner";
import { TeamDeliverable, TeamDownload } from "../TeamDeliverable";
import { WorkText } from "../WorkText";
import { workProblem } from "../team/work-actions";
import type { BoardFileRef, BoardItem, BoardItemCreateBody, BoardItemPatchBody, BoardItemResponse } from "../../../shared/board";
import { cn } from "@/lib/cn";
import { Select } from "../Select";
import { groupDisplayName } from "@/lib/group-name";
import { t, intlLocale } from "@/lib/i18n";
import { workStatus } from "@/lib/room-work";
import { isPending, late, needsAttention, needsOwner } from "@/lib/team-work";
import { useShowThreads } from "@/lib/thread-preferences";
import { api } from "@/state/api";
import { openThread } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useStoreRef } from "@/state/store-ref";
import { useTeamPeople } from "@/state/team-people";
import type { RoomWork } from "../room-feed/use-room-work";
import { useRelativeNow } from "../SidebarThreadRow";
import { TeamAssignment, control, option, primary, type FormMode } from "../TeamAssignment";

const tabs = ["recent", "attention", "decisions", "finished"] as const;
const modes = ["assign", "decision"] as const;
const date = (at: number) => new Date(at).toLocaleDateString(intlLocale(), { month: "short", day: "numeric" });
const icon = "ui-icon-button size-9 shrink-0 hover:bg-raised max-md:size-11";

function WorkActions({ item, you, manage, busy, patch, reassign }: {
  item: BoardItem; you: string | null; manage: boolean; busy: boolean;
  patch: (body: BoardItemPatchBody) => void; reassign: () => void;
}) {
  const [text, setText] = useState("");
  const [editing, setEditing] = useState(false);
  const request = useRef<HTMLButtonElement>(null);
  const [file, setFile] = useState<BoardFileRef>();
  const flow = item.handoff;
  const reviewing = item.state === "ready" && flow?.phase === "review";
  const mine = flow && item.state === "ready" && !reviewing && item.forPerson?.key === you;
  const act = (action: BoardItemPatchBody["action"], result?: string) => patch({ action, expectedAt: item.updatedAt, result, file });
  const dismiss = () => {
    setEditing(false);
    setText("");
    requestAnimationFrame(() => request.current?.focus());
  };
  if (item.decision || (!mine && !manage)) return null;
  const reassignable = !reviewing && ["waiting", "ready", "failed", "cancelled"].includes(item.state);
  return <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
    {reviewing && manage && (editing ? <div className="space-y-2" onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !busy) { event.preventDefault(); dismiss(); }
    }}>
      <textarea autoFocus rows={3} className={control} maxLength={2000} value={text} onChange={e => setText(e.target.value)}
        aria-label={t("home.feedback")} placeholder={t("home.feedback")} />
      <div className="flex flex-wrap gap-2">
        <button className={primary} disabled={!text.trim()} onClick={() => act("return", text.trim())}>{t("home.sendFeedback")}</button>
        <button className={option} onClick={dismiss}>{t("common.cancel")}</button>
      </div>
    </div> : <div className="flex flex-wrap gap-2">
      <button className={primary} onClick={() => act("approve")}>{t("home.approve")}</button>
      <button ref={request} className={option + " bg-raised"} onClick={() => setEditing(true)}>{t("home.again")}</button>
    </div>)}
    {mine && <>
      <textarea rows={3} className={control} maxLength={2000} value={text} onChange={e => setText(e.target.value)}
        aria-label={t("home.output")} placeholder={t("home.output")} />
      <TeamDeliverable file={file} change={setFile} />
      <div className="flex flex-wrap gap-2">
        {flow?.phase === "assigned" && <button className={option} onClick={() => act("accept")}>{t("home.accept")}</button>}
        <button className={primary} disabled={!text.trim() && !file} onClick={() => act("submit", text.trim() || file?.path)}>{t(flow?.review ? "home.submit" : "home.finish")}</button>
      </div>
    </>}
    {manage && reassignable && <button className={option + " self-start bg-raised"} onClick={reassign}>{t("home.reassign")}</button>}
    {manage && !isPending(item) && <button className={option + " self-start"} onClick={() => act("reopen")}>{t("home.reopen")}</button>}
  </fieldset>;
}

export function TeamWork({ view, work, retry }: { view: TeamWorkView; work: RoomWork; retry: () => void }) {
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState(false);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<typeof tabs[number]>("recent");
  const [search, setSearch] = useState("");
  const [groupId, setGroupId] = useState(view.groupId ?? "");
  const { threadId: thread, text: source } = view;
  const setThread = (id?: string) => selectInboxWork(view, id);
  const [mode, setMode] = useState<FormMode | undefined>(view.text !== undefined ? "assign" : undefined);
  const [base, setBase] = useState<BoardItem>();
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const people = useTeamPeople();
  const groups = useStoreSelector(state => state.groups).filter(g => !g.dm);
  const activeGroup = useStoreSelector(state => state.activeView === "chat" ? state.selectedId : "");
  const bots = useStoreSelector(state => state.bots);
  const { byThread, you, failed } = work;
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
    tab === "decisions" ? scoped.filter(item => item.decision) : scoped)
    .filter(item => [item.title, item.result, owner(item), item.createdBy.name, groupDisplayName(room(item))].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const command = async (body: BoardItemCreateBody | BoardItemPatchBody) => {
    if (busy) return;
    const creating = "groupId" in body;
    setBusy(true); setError("");
    try {
      const { item } = await api<BoardItemResponse>("/api/board/items" + (creating ? "" : "/" + thread), {
        method: creating ? "POST" : "PATCH", body: JSON.stringify(body),
      });
      if (creating) setThread(item.threadId);
      setMode(undefined); setBase(undefined);
      if (creating) { setTab("recent"); setSearch(""); setGroupId(""); }
    } catch (reason) {
      setError(workProblem(reason));
    } finally { setBusy(false); }
  };
  const back = () => {
    setError(""); setBase(undefined);
    if (mode) { setMode(undefined); if (source !== undefined) setThread(); }
    else if (view.fromMyWork) readInboxLine(null);
    else setThread(undefined);
  };
  const navigate = (item: BoardItem) => {
    if (openThread(store.dispatch, { botId: item.groupId, threadId: item.threadId }, store.state(), showThreads)) closeInbox();
  };
  const last = selected?.handoff?.deliveries.at(-1);
  const manage = people?.admin || (selected?.createdBy.kind === "person" && selected.createdBy.id === you);
  const writable = selected && !room(selected).memberIds.some(id => bots.some(bot => bot.id === id && bot.yourAccess === "view"));
  const review = selected?.state === "ready" && selected.handoff?.phase === "review";
  const personalReview = review && selected.forPerson?.key === you && writable && manage;
  const target = selected?.handoff?.target;
  const senders = target?.kind === "person" && last?.by === target.name ? people?.people.filter(person => person.name === target.name) : undefined;
  const author = senders?.length === 1 ? senders[0] : undefined;
  const changes = selected?.handoff?.phase === "returned" && last?.feedback && last.reviewer;
  const canCancel = selected && writable && manage && !selected.decision && isPending(selected);
  const groupOptions = groups.map(group => <option key={group.id} value={group.id}>{groupDisplayName(group)}</option>);
  return <div data-inbox-team="" className="flex min-h-0 flex-1 flex-col text-ink" onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || !(thread || mode)) return;
    event.preventDefault();
    if (!busy) back();
  }}>
      <div className="flex shrink-0 items-center gap-1 px-3 py-2">
        {thread || mode ? <>
          <button className={icon} aria-label={t("home.back")} disabled={busy} onClick={back}><ArrowLeft size={17} className="rtl:rotate-180" /></button>
          {mode || !selected ? <h3 className="truncate text-[15px] font-medium">{t(mode === "reassign" ? "home.reassign" : mode === "catch" ? "home.catch" : mode ? "home.new" : "home.details")}</h3> :
            <button className="inline-flex min-h-9 min-w-0 items-center gap-1 text-[13px] text-ink-secondary hover:text-ink hover:underline max-md:min-h-11"
              aria-label={t("home.reply")} title={t("home.reply")} onClick={() => navigate(selected)}>
              <span className="truncate">{groupDisplayName(room(selected))}</span><ArrowUpRight size={14} className="shrink-0" />
            </button>}
        </> : <>
          <button className={primary} onClick={() => setMode("assign")}><Plus size={15} />{t("home.new")}</button>
          <button className={option} onClick={() => setMode("catch")}><Sparkles size={15} />{t("home.catch")}</button>
          <button className={cn(icon, "ms-auto", filters && "bg-raised")} aria-label={t("home.search")} title={t("home.search")}
            aria-expanded={filters} onClick={() => { setFilters(!filters); setSearch(""); setGroupId(""); }}><Search size={16} /></button>
        </>}
      </div>
      <div key={mode === "decision" ? "assign" : mode ?? thread ?? "list"} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 text-[14px]">
        {failed ? <p role="alert">{t("home.failed")} <button className={option} onClick={retry}>{t("home.retry")}</button></p> :
        !you ? <p role="status">{t("home.loading")}</p> :
        mode ? <>
          {mode !== "reassign" && mode !== "catch" && <div className="mb-4 flex flex-wrap gap-1">
            {modes.map(m => <button key={m} aria-pressed={mode === m} disabled={busy}
              className={cn(option, m === mode ? "bg-raised" : "text-ink-secondary")} onClick={() => { setMode(m); setError(""); }}>{t(`home.${m}`)}</button>)}
          </div>}
          <TeamAssignment mode={mode} groups={groups} initialGroup={groupId || (source === undefined ? activeGroup : "")} items={all} initialText={source} current={base} busy={busy} send={command} />
        </> : thread ? !selected ? <p>{t("home.unavailable")}</p> :
        <div className="flex flex-col gap-4 [overflow-wrap:anywhere]">
          <div>
            <h3 dir="auto" className="text-[18px] font-semibold leading-snug">{selected.title}</h3>
            {selected.handoff?.deliveries.length ? <OutcomeRow origin={{ kind: "work", groupId: selected.groupId, threadId: selected.threadId }} updatedAt={selected.updatedAt} /> : null}
            {last && <FindingPreview origin={{kind:"work",threadId:selected.threadId,groupId:selected.groupId,deliveryAt:last.at}}/>}
            {last && selected.state==="done" && <RepeatSummary origin={{kind:"work",threadId:selected.threadId,groupId:selected.groupId,deliveryAt:last.at}}/>}
            {last && selected.handoff?.deliveries.some(d=>d.feedback) && <TeachResult key={selected.threadId+selected.updatedAt} origin={{kind:"work",threadId:selected.threadId,groupId:selected.groupId,deliveryAt:last.at}} feedback={changes ? last.feedback : undefined} />}
            <p className="mt-1 text-[13px] text-ink-secondary">{[
              !personalReview && !changes && status(selected),
              !last && t("home.by", { name: selected.createdBy.name }),
              isPending(selected) && selected.handoff?.dueAt && t("home.dueOn", { date: date(selected.handoff.dueAt) }),
            ].filter(Boolean).join(" · ")}</p>
          </div>
          {selected.question && <WorkText text={selected.question.text} />}
          {selected.needs.map(key => byThread.get(key)).map(item => item && <button key={item.threadId} className="text-start underline" onClick={() => setThread(item.threadId)}>{t("home.need", { title: item.title })} · {status(item)}</button>)}
          {changes && last && <div className="space-y-1">
            <p className="text-[14px] font-medium">{t("home.changesBy", { name: changes })}</p>
            <WorkText text={last.feedback!} />
          </div>}
          {!changes && (last || selected.result) && <div className="space-y-2">
            {last && <div className="flex items-center gap-2 text-[14px] font-medium">
              {author && <PersonFace person={author} size={26} />}
              <span>{personalReview ? t("home.asksApproval", { name: botName(last.by) ?? last.by }) : botName(last.by) ?? last.by}</span>
            </div>}
            {(!last?.file || (selected.result || last.text) !== last.file.path) && <WorkText text={selected.result || last?.text || ""} />}
            {last?.file && <TeamDownload file={last.file} />}
            {last?.reviewer && <p className="pt-2 text-[13px] font-medium">{t("home.reviewed", { name: last.reviewer })}</p>}
            {last?.feedback && <WorkText text={last.feedback} />}
          </div>}
          {writable && <WorkActions key={selected.threadId + (review ? "review" : "work") + selected.handoff?.deliveries.length} item={selected} you={you} manage={Boolean(manage)} busy={busy} patch={command}
            reassign={() => { setBase(selected); setMode("reassign"); }} />}
          {(last || canCancel) && <details className="text-[13px] text-ink-secondary">
            <summary className="cursor-pointer py-2 hover:text-ink">{t("home.details")}</summary>
            {last && <p className="py-2">{t("home.by", { name: selected.createdBy.name })} · {date(selected.createdAt)}</p>}
            {(selected.handoff?.deliveries.length ?? 0) > (changes ? 0 : 1) && <>
              <p className="py-1 font-medium">{t("home.history")}</p>
              {selected.handoff?.deliveries.slice(0, changes ? undefined : -1).reverse().map(d => <div key={d.at} className="mt-2 border-s-2 border-hairline ps-3 text-ink">
                <p className="text-[13px] text-ink-secondary">{botName(d.by) ?? d.by} · {date(d.at)}</p><WorkText text={d.text} />
                {d.file && <TeamDownload file={d.file} />}
                {d !== last && d.reviewer && <p className="mt-1 font-medium">{d.reviewer}</p>}{d !== last && d.feedback && <WorkText text={d.feedback} />}
              </div>)}
            </>}
            {canCancel && <button className="min-h-10 text-danger hover:underline" disabled={busy} onClick={() => {
              if (window.confirm(t("home.confirm"))) void command({ action: "cancel", expectedAt: selected.updatedAt });
            }}>{t("home.stop")}</button>}
          </details>}
        </div> : <>
          {filters && <div className="mb-2 flex flex-col gap-2">
            <input type="search" className={control} aria-label={t("home.search")} placeholder={t("home.search")} value={search} onChange={e => setSearch(e.target.value)} />
            <Select aria-label={t("home.filter")} className="w-full" value={groupId} onChange={e => setGroupId(e.target.value)}><option value="">{t("home.all")}</option>{groupOptions}</Select>
          </div>}
          <div className="flex min-h-10 items-center justify-between gap-2 text-[13px] text-ink-secondary">
            <Select variant="ghost" className="max-w-[65%]" aria-label={t("home.show")} value={tab}
              onChange={e => setTab(tabs.find(key => key === e.target.value) ?? "recent")}>
              {tabs.map(key => <option key={key} value={key}>{t(`home.${key}`)}</option>)}
            </Select>
            {urgent.length > 0 && tab !== "attention" && <button className="truncate py-2 hover:underline" onClick={() => setTab("attention")}>{t("home.attention")} · {urgent.length}</button>}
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
                <button className="flex w-full items-center gap-2 rounded-lg py-3 text-start hover:bg-raised" onClick={() => setThread(item.threadId)}>
                  <Icon size={18} className={cn("shrink-0", overdue || item.state === "failed" ? "text-danger" : "text-ink-secondary")} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-medium" dir="auto">{item.title}</span>
                    <span className="mt-0.5 line-clamp-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">{[groupDisplayName(room(item)), owner(item) && status(item).includes(owner(item)!) ? undefined : owner(item) ?? item.createdBy.name, status(item)].filter(Boolean).join(" · ")}</span>
                  </span>
                  <span className={cn("shrink-0 text-[12px]", overdue ? "font-medium text-danger" : "text-ink-secondary")}>
                    {overdue && <span className="block">{t("home.overdue")}</span>}{date(isPending(item) && item.handoff?.dueAt || item.updatedAt)}
                  </span>
                </button>
              </li>;
            })}
          </ul>

        </>}
        {error && <p className="mt-3 text-[14px] text-danger" role="alert">{error}</p>}
      </div>
  </div>;
}
