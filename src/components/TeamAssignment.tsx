import { useEffect, useState } from "react";
import type { BoardItem, BoardItemCreateBody, BoardItemPatchBody } from "../../shared/board";
import { Select } from "./Select";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { catchUpBrief, catchUpThreads, isPending } from "@/lib/team-work";
import { api } from "@/state/api";
import type { Bot, Group, Message } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

export const control = "min-h-10 w-full min-w-0 rounded-lg border border-hairline bg-inset px-3 py-2 text-[14px] font-normal text-ink outline-none focus:border-focus max-md:min-h-11";
export const option = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[14px] font-medium hover:bg-raised disabled:opacity-40 max-md:min-h-11";
export const primary = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[14px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-40 max-md:min-h-11";
const field = "flex min-w-0 flex-col gap-1.5 text-[13px] font-medium text-ink-secondary";
export const localDate = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
export type Person = { email: string; name: string };
/** A day picked in a form as the moment it ends here; the time it already had while the day is the same. */
export const endOfDay = (day: string, previous?: number) =>
  previous && localDate(previous) === day ? previous : day ? new Date(day + "T23:59:59.999").getTime() : undefined;
export type FormMode = "assign" | "decision" | "catch" | "reassign";

/** Who a group's work can be given to: its people. `people` is absent when that could not be read. */
export function useCandidates(groupId: string) {
  const [data, setData] = useState<{ id: string; people?: Person[] }>();
  useEffect(() => {
    if (!groupId) return;
    let active = true;
    void api<{ people: Person[] }>("/api/board/people?groupId=" + encodeURIComponent(groupId))
      .then(({ people }) => { if (active) setData({ id: groupId, people }); })
      .catch(() => { if (active) setData({ id: groupId }); });
    return () => { active = false; };
  }, [groupId]);
  return data?.id === groupId ? data : undefined;
}

function Recap({ group, items, days, text, change }: { group: Group; items: BoardItem[]; days: number; text: string; change: (text: string) => void }) {
  const [attempt, retry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [snapshot] = useState({ group, items });
  useEffect(() => {
    const since = Date.now() - days * 86400000;
    let active = true;
    const requests = catchUpThreads(snapshot.group, since).map(async task => {
      const { messages } = await api<{ messages: Message[] }>("/api/threads/" + encodeURIComponent(task.threadId) + "/messages?limit=12");
      return { title: task.title, messages };
    });
    void Promise.all(requests).then(threads => {
      if (!active) return;
      const brief = catchUpBrief(snapshot.group.id, since, snapshot.items, threads);
      change(brief);
      setLoading(false);
      if (!brief) setError(t("home.noNews"));
    }).catch(() => { if (active) { setLoading(false); setError(t("home.failed")); } });
    return () => { active = false; };
  }, [snapshot, days, change, attempt]);
  if (loading) return <p role="status" className="text-[13px] text-ink-secondary">{t("home.loading")}</p>;
  if (error) return <p role="status" className="text-[13px] text-ink-secondary">{error}
    <button type="button" className={option} onClick={() => { setLoading(true); setError(""); retry(n => n + 1); }}>{t("home.retry")}</button>
  </p>;
  return <div className="space-y-2">
    <p className="text-[14px] leading-5">{t("home.source", { group: groupDisplayName(group) })}</p>
    <details>
      <summary className="cursor-pointer py-1.5 text-[13px] font-medium text-ink-secondary">{t("home.showPrompt")}</summary>
      <p className="mb-2 text-[13px] text-ink-secondary">{t("home.scope")}</p>
      <textarea className={control} aria-label={t("home.brief")} dir="auto" rows={7} value={text} onChange={e => change(e.target.value)} />
    </details>
  </div>;
}

export function TeamAssignment({ mode, initialText, initialGroup, groups, items, current, busy, send }: {
  mode: FormMode; initialText?: string; initialGroup?: string; groups: Group[]; items: BoardItem[]; current?: BoardItem;
  busy: boolean; send: (body: BoardItemCreateBody | BoardItemPatchBody) => void;
}) {
  const bots = useStoreSelector(state => state.bots);
  const recap = mode === "catch", decision = mode === "decision", moving = mode === "reassign";
  const available = recap ? groups.filter(g => g.memberIds.some(id => bots.some(b => b.id === id && !b.hidden))
    && !g.memberIds.some(id => bots.some(b => b.id === id && b.yourAccess === "view"))) : groups;
  const [id, setId] = useState(current?.groupId ?? (available.some(g => g.id === initialGroup) ? initialGroup! :
    available.length === 1 && initialText === undefined ? available[0]!.id : ""));
  const [title, setTitle] = useState("");
  const [text, setText] = useState(initialText ?? "");
  const [days, setDays] = useState(1);
  const [picked, setOwner] = useState("");
  const [due, setDue] = useState(current?.handoff?.dueAt ? localDate(current.handoff.dueAt) : "");
  const [wait, setWait] = useState("");
  const [review, setReview] = useState(false);
  const group = available.find(g => g.id === id);
  const members = (group?.memberIds ?? []).map(key => bots.find(bot => bot.id === key)).filter((bot): bot is Bot => Boolean(bot && !bot.hidden));
  const owner = recap && members.length === 1 ? "b:" + members[0]!.id : picked;
  const readOnly = members.some(bot => bot.yourAccess === "view");
  const candidates = useCandidates(!decision && !recap ? id : "");
  const people = candidates?.people ?? [];
  const deps = items.filter(item => item.groupId === id && isPending(item));
  const firstLine = text.trim().split(/\r?\n/, 1)[0];
  const displayTitle = recap ? t("home.summary") : (!decision && title.trim()) || firstLine.slice(0, 120);
  const valid = group && !readOnly && (moving || text.trim()) && (decision || members.some(bot => owner === "b:" + bot.id)
    || (!recap && people.some(one => owner === "p:" + one.email))) && (!recap || text.trim()) && text.length <= (decision ? 2000 : 20000);
  const submit = () => {
    if (!valid || busy) return;
    const target = { ...(owner.startsWith("b:") ? { forBotId: owner.slice(2) } : { forEmail: owner.slice(2) }),
      dueAt: endOfDay(due, current?.handoff?.dueAt) };
    if (moving) return send({ action: "assign", expectedAt: current?.updatedAt, ...target });
    send({ groupId: id, title: displayTitle, text: text.trim(),
      ...(decision ? { decision: true } : { ...target, review, ...(wait ? { needs: [wait] } : {}) }) });
  };
  if (recap && !available.length) return <p className="text-ink-secondary">{t("home.noBot")}</p>;
  if (!groups.length) return <p>{t("home.noGroup")}</p>;
  return <form className="flex flex-col gap-4 [overflow-wrap:anywhere]" onSubmit={event => { event.preventDefault(); submit(); }}>
    {moving && <p className="text-[16px] font-medium">{current?.title}</p>}
    {!moving && <label className={field}>{t("home.group")}
      <Select required className="w-full" value={id} onChange={event => {
        setId(event.target.value); setOwner(""); setWait(""); if (recap) setText("");
      }}><option value="">{t("home.choose")}</option>
        {available.map(g => <option key={g.id} value={g.id}>{groupDisplayName(g)}</option>)}
      </Select>
    </label>}
    {readOnly && <p role="alert">{t("home.noAccess")}</p>}
    {initialText !== undefined && <p className="text-[13px] text-ink-secondary">{group ? t("home.preview", { group: groupDisplayName(group) }) : t("home.confirmScope")}</p>}
    {recap && <>
      <label className={field}>{t("home.period")}<Select className="w-full" value={days} onChange={e => { setText(""); setDays(Number(e.target.value)); }}>
        <option value="1">{t("home.day")}</option><option value="7">{t("home.week")}</option>
      </Select></label>
      {group && <Recap key={id + days} group={group} items={items} days={days} text={text} change={setText} />}
    </>}
    {!moving && !recap && <>
      <label className={field}>{t(decision ? "home.whatDecision" : "home.whatWork")}
        <textarea className={control} required dir="auto" rows={3} value={text} onChange={e => setText(e.target.value)} />
      </label>
    </>}
    {text.length > (decision ? 2000 : 20000) && <p role="alert">{t("home.limit")}</p>}
    {!decision && (!recap || members.length > 1) && <>
        <label className={field}>{t(recap ? "home.ask" : "home.who")}
          <Select className="w-full" disabled={!group || readOnly} required value={owner} onChange={e => setOwner(e.target.value)}>
            <option value="">{t("home.pick")}</option>
            {!recap && people.length > 0 && <optgroup label={t("home.people")}>{people.map(one => <option key={one.email} value={"p:" + one.email}>{people.some(other => other !== one && other.name === one.name) ? one.name + " · " + one.email : one.name || one.email}</option>)}</optgroup>}
            {members.length > 0 && <optgroup label={t("home.bots")}>{members.map(bot => <option key={bot.id} value={"b:" + bot.id}>{bot.name}</option>)}</optgroup>}
          </Select>
        </label>
        {moving && <label className={field}>{t("home.due")}<input type="date" className={control} value={due} onChange={e => setDue(e.target.value)} /></label>}
      {candidates && !candidates.people && <p role="alert">{t("home.failed")}</p>}
      {!moving && !recap && <details>
        <summary className="cursor-pointer py-1 font-medium text-ink-secondary">{t("home.options")}</summary>
        <div className="mt-2 flex flex-col gap-3">
        <label className={field}>{t("home.task")}<input className={control} maxLength={120} placeholder={firstLine.slice(0, 120)} value={title} onChange={e => setTitle(e.target.value)} /></label>
        <label className={field}>{t("home.due")}<input type="date" className={control} value={due} onChange={e => setDue(e.target.value)} /></label>
        {deps.length > 0 && <label className={field}>{t("home.depends")}<Select className="w-full" value={wait} onChange={e => setWait(e.target.value)}>
          <option value="">{t("home.none")}</option>{deps.map(item => <option key={item.threadId} value={item.threadId}>{item.title}</option>)}
        </Select></label>}
        <label className="flex min-h-10 items-center gap-2 text-[14px]"><input type="checkbox" className="size-4 accent-accent" checked={review} onChange={e => setReview(e.target.checked)} />{t("home.review")}</label>
        </div>
      </details>}
    </>}
    <button type="submit" className={primary + " w-full [overflow-wrap:anywhere]"} disabled={!valid || busy}>
      {moving ? t("home.reassign") : recap && members.length === 1 ? t("home.askBot", { name: members[0]!.name }) : group ? t("home.send", { group: groupDisplayName(group) }) : t("home.choose")}
    </button>
  </form>;
}
