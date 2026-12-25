import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import type { BoardItem, BoardItemCreateBody, BoardItemPatchBody } from "../../../shared/board";
import { cn } from "@/lib/cn";
import { ensureDefaultGroup } from "@/lib/department-api";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { BOARD_LIMITS } from "../../../shared/board";
import { Select } from "../Select";
import { Switch } from "../SettingsPrimitives";
import { endOfDay, localDate, useCandidates } from "../TeamAssignment";
import { FIELD, FIELD_LABEL, PAGE_SIDE } from "./look";
import type { useWorkChange } from "./work-actions";
import { EVERYONE, workPlace, workPlaces } from "./work";

export const WORK_BUTTON = "ui-button ui-button-primary h-9 min-w-[68px] rounded-full px-4 text-[15px] font-normal touch:h-11";
const WORK_FIELD = `${FIELD} touch:text-[16px]`;
export const WORK_TEXT = `${WORK_FIELD} h-auto min-h-[84px] resize-none py-2 [field-sizing:content] max-h-64`;

const PICK = "w-full [&_[data-look=select]]:h-9 [&_[data-look=select]]:border-ink/10 [&_[data-look=select]]:bg-app [&_[data-look=select]]:py-0 [&_[data-look=select]]:ps-2.5 touch:[&_[data-look=select]]:h-11 touch:[&_[data-look=select]]:text-[16px] touch:[&_[data-select-native]]:text-[16px] [&_[data-select-native]]:h-9 [&_[data-select-native]]:py-0";
const DATE = `${WORK_FIELD} [color-scheme:var(--code-color-scheme)]`;

const Labelled = ({ id, label, children }: { id?: string; label: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-1.5"><label htmlFor={id} className={FIELD_LABEL}>{label}</label>{children}</div>
);

function useTakers(groupId: string) {
  const group = useStoreSelector((state) => state.groups.find((one) => one.id === groupId)), bots = useStoreSelector((state) => state.bots);
  const team = useTeamPeople(), answer = useCandidates(group ? groupId : "");
  const members = (group?.memberIds ?? []).map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is Bot => Boolean(bot && !bot.hidden));
  return { group, members, people: group ? answer?.people ?? [] : groupId === EVERYONE ? team?.people ?? [] : [], failed: Boolean(answer && !answer.people), readOnly: members.some((bot) => bot.yourAccess === "view") };
}

function Who({ id, groupId, value, onChange }: { id: string; groupId: string; value: string; onChange: (value: string) => void }) {
  const { members, people, failed, readOnly } = useTakers(groupId);
  const twice = (name: string) => people.filter((one) => one.name === name).length > 1;
  return <>
    <Select id={id} size="lg" className={PICK} required disabled={readOnly} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">{t("home.pick")}</option>
      {people.length > 0 && <optgroup label={t("home.people")}>{people.map((one) => <option key={one.email} value={`p:${one.email}`}>{twice(one.name) ? `${one.name} · ${one.email}` : one.name || one.email}</option>)}</optgroup>}
      {members.length > 0 && <optgroup label={t("home.bots")}>{members.map((bot) => <option key={bot.id} value={`b:${bot.id}`}>{bot.name}</option>)}</optgroup>}
    </Select>
    {(readOnly || failed) && <p role="alert" className="ps-2 text-[13px] leading-5 text-danger">{t(readOnly ? "inbox.work.noAccess" : "inbox.work.noPeople")}</p>}
  </>;
}

const taker = (value: string) => (value.startsWith("b:") ? { forBotId: value.slice(2) } : { forEmail: value.slice(2) });

type Change = ReturnType<typeof useWorkChange>;

export function WorkReassign({ item, change: { busy, change }, onDone }: { item: BoardItem; change: Change; onDone: () => void }) {
  const [who, setWho] = useState(""), [due, setDue] = useState(item.handoff?.dueAt ? localDate(item.handoff.dueAt) : "");
  const ids = useId();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const body: BoardItemPatchBody = { action: "assign", expectedAt: item.updatedAt, ...taker(who), dueAt: endOfDay(due, item.handoff?.dueAt) };
    if (who && await change(item.threadId, body)) onDone();
  };
  return (
    <form data-work-form="reassign" onSubmit={(event) => void submit(event)} className="flex flex-col gap-4 px-[9px] pt-2">
      <p dir="auto" className={cn("text-[17px] font-medium leading-6 text-ink [overflow-wrap:anywhere]", PAGE_SIDE)}>{item.title}</p>
      <Labelled id={`${ids}who`} label={t("inbox.work.who")}><Who id={`${ids}who`} groupId={item.groupId} value={who} onChange={setWho} /></Labelled>
      <Labelled id={`${ids}due`} label={t("inbox.work.when")}><input id={`${ids}due`} type="date" className={DATE} value={due} onChange={(event) => setDue(event.target.value)} /></Labelled>
      <button type="submit" disabled={busy || !who} className={cn(WORK_BUTTON, "mt-2 self-end")}>{t("home.reassign")}</button>
    </form>
  );
}

/** What needs doing, who does it and by when. The conversation it starts is in a group chat, so the form says who reads it. */
export function WorkForm({ text: start, groupId: asked, change: { busy, change, fail }, onMade }: { text?: string; groupId?: string; change: Change; onMade: (item: BoardItem) => void }) {
  const groups = useStoreSelector((state) => state.groups).filter((group) => !group.dm);
  const open = useStoreSelector((state) => (state.activeView === "chat" ? state.selectedId : null));
  const team = useStoreSelector((state) => state.config?.team?.name) ?? "";
  const dispatch = useStoreDispatch(), ids = useId(), words = useRef<HTMLTextAreaElement>(null);
  const places = workPlaces(groups, useStoreSelector((state) => state.departmentMeta.everyoneRemoved === true));
  const [groupId, setGroupId] = useState(() => workPlace(groups, places, asked, open));
  const [text, setText] = useState(start ?? ""), [picked, setWho] = useState(""), [due, setDue] = useState(""), [check, setCheck] = useState(false);
  const [starting, setStarting] = useState(false);
  const { group, readOnly, people, members } = useTakers(groupId);
  const who = people.some((one) => picked === `p:${one.email}`) || members.some((bot) => picked === `b:${bot.id}`) ? picked : "";
  const everyone = group?.defaultKind === "team" || groupId === EVERYONE;
  const ready = Boolean((group || everyone) && text.trim() && who && !readOnly && text.length <= BOARD_LIMITS.textMax);
  useEffect(() => { const box = words.current; box?.focus(); box?.setSelectionRange(box.value.length, box.value.length); }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy || starting) return;
    setStarting(true);
    try {
      const home = group ?? await ensureDefaultGroup({ kind: "team" }).then((made) => { dispatch({ type: "groupPatched", group: made.group }); return made.group; }).catch((reason: unknown) => { fail(reason); return null; });
      if (!home) return;
      const said = text.trim(), body: BoardItemCreateBody = { groupId: home.id, title: said.split(/\r?\n/, 1)[0]!.slice(0, BOARD_LIMITS.titleMax), text: said, ...taker(who), dueAt: endOfDay(due), review: check };
      const item = await change(null, body);
      if (item) onMade(item);
    } finally { setStarting(false); }
  };
  const name = (id: string) => { const one = groups.find((other) => other.id === id); return one ? groupDisplayName(one) : t("team.defaultGroup.teamHub"); };
  return (
    <form data-work-form="new" onSubmit={(event) => void submit(event)} className="flex flex-col gap-4 px-[9px] pt-2">
      <Labelled id={`${ids}what`} label={t("home.whatWork")}>
        <textarea ref={words} id={`${ids}what`} dir="auto" required rows={3} className={WORK_TEXT} value={text} onChange={(event) => setText(event.target.value)} />
        {text.length > BOARD_LIMITS.textMax && <p role="alert" className="ps-2 text-[13px] leading-5 text-danger">{t("home.limit")}</p>}
      </Labelled>
      <Labelled id={`${ids}who`} label={t("inbox.work.who")}><Who id={`${ids}who`} groupId={groupId} value={who} onChange={setWho} /></Labelled>
      <Labelled id={`${ids}due`} label={t("inbox.work.when")}><input id={`${ids}due`} type="date" className={DATE} value={due} onChange={(event) => setDue(event.target.value)} /></Labelled>
      {places.length > 1 && <Labelled id={`${ids}group`} label={t("inbox.work.group")}>
        <Select id={`${ids}group`} size="lg" className={PICK} required value={groupId} onChange={(event) => setGroupId(event.target.value)}>
          {!groupId && <option value="">{t("home.choose")}</option>}
          {places.map((id) => <option key={id} value={id}>{name(id)}</option>)}
        </Select>
      </Labelled>}
      <label className="flex min-h-9 cursor-pointer items-center justify-between gap-4 ps-2 text-[15px] leading-5 text-ink touch:min-h-11">{t("inbox.work.check")}
        <Switch small checked={check} onClick={() => setCheck(!check)} aria-label={t("inbox.work.check")} />
      </label>
      <div className="mt-2 flex items-center justify-between gap-4">
        <p className="min-w-0 text-pretty ps-2 text-[13px] leading-5 text-ink-tertiary">{everyone ? t("inbox.work.seenByAll", { team }) : group ? t("inbox.work.seenBy", { group: name(group.id) }) : ""}</p>
        <button type="submit" disabled={!ready || busy || starting} className={cn(WORK_BUTTON, "shrink-0")}>{t("inbox.work.create")}</button>
      </div>
    </form>
  );
}
