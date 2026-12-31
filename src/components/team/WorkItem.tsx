import {CampaignReview} from "@/components/workflows/CampaignReview";
import {BatchProgress} from "@/components/workflows/BatchProgress";
import {FindingPreview} from "@/components/workflows/FindingPreview";
import { RepeatSummary } from "@/components/workflows/RepeatSummary";
import { TeachResult } from "@/components/workflows/TeachResult";
import { OutcomeRow } from "@/components/workflows/OutcomeRow";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import type { BoardFileRef, BoardItem, BoardItemPatchBody } from "../../../shared/board";
import { cn } from "@/lib/cn";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { isPending, needsOwner } from "@/lib/team-work";
import { TOUCH_SCREEN } from "@/lib/use-media-query";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { ConfirmDialog } from "../ConfirmDialog";
import { TeamDeliverable, TeamDownload } from "../TeamDeliverable";
import { WorkText } from "../WorkText";
import { workAsk } from "../inbox/waiting";
import { COLUMN_ROW, PAGE_SIDE, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./look";
import { WORK_TEXT } from "./WorkForm";
import { workDay, workFacts, type WorkWords } from "./work";
import { useWorkChange } from "./work-actions";

const FILE = "self-start bg-ink/[0.06] rounded-xl hover:bg-ink/[0.1] hover:no-underline";

const Act = ({ label, value, danger = false, opens = false, onPress }: { label: string; value?: string; danger?: boolean; opens?: boolean; onPress: () => void }) => (
  <button type="button" onClick={onPress} className={cn(COLUMN_ROW, danger && "text-danger")}>
    <span className={cn("truncate", value ? "shrink-0" : "min-w-0 flex-1")}>{label}</span>
    {value && <span dir="auto" className="min-w-0 flex-1 truncate text-ink-tertiary ltr:text-right rtl:text-left">{value}</span>}
    {opens && <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />}
  </button>
);

export const WorkFacts = ({ item, words }: { item: BoardItem; words: WorkWords }) => <>
  {workFacts(item, words).map((fact, at) => <span key={at} className={fact.late && "text-danger"}>{at > 0 && <span className="text-ink-tertiary"> · </span>}{fact.text}</span>)}
</>;

function HandIn(props: ComponentProps<"textarea">) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (document.activeElement?.contains(field.current) && !window.matchMedia?.(TOUCH_SCREEN).matches) field.current?.focus({ preventScroll: true });
  }, []);
  return <textarea ref={field} rows={3} dir="auto" className={WORK_TEXT} maxLength={2000} aria-label={t("inbox.work.handIn")} placeholder={t("inbox.work.handIn")} {...props} />;
}

export function WorkItem({ item, words, limit, onOpen, onReassign, onTalk }: { item: BoardItem; words: WorkWords; limit: ReactNode; onOpen: (threadId: string) => void; onReassign: () => void; onTalk: () => void }) {
  const { busy, problem, change } = useWorkChange();
  const group = useStoreSelector((state) => state.groups.find((one) => one.id === item.groupId));
  const canWrite = !useStoreSelector((state) => state.bots.some((bot) => bot.yourAccess === "view" && group?.memberIds.includes(bot.id)));
  const admin = useTeamPeople()?.admin === true;
  const [text, setText] = useState(""), [file, setFile] = useState<BoardFileRef>(), [asking, setAsking] = useState(false), [more, setMore] = useState(false), [stopping, setStopping] = useState(false);
  const again = useRef<HTMLButtonElement>(null), whole = useRef<HTMLDivElement>(null);
  const { you, bot } = words, flow = item.handoff, last = flow?.deliveries.at(-1);
  const manage = canWrite && (admin || (item.createdBy.kind === "person" && item.createdBy.id === you));
  const reviewing = item.state === "ready" && flow?.phase === "review", ask = canWrite ? workAsk(item, you) : null;
  const mine = canWrite && item.state === "ready" && !reviewing && item.forPerson?.key === you;
  const movable = manage && !item.decision && !reviewing && ["waiting", "ready", "failed", "cancelled"].includes(item.state);
  const settled = !isPending(item) && !item.decision, botsTurn = item.state === "ready" && !item.forPerson && !item.forDepartment;
  const keepFocus = () => requestAnimationFrame(() => { if (document.activeElement === document.body) whole.current?.focus({ preventScroll: true }); });
  const send = async (body: BoardItemPatchBody) => {
    if (await change(item.threadId, body)) { setText(""); setFile(undefined); setAsking(false); }
    keepFocus();
  };
  const act = (action: BoardItemPatchBody["action"], result?: string) => void send({ action, expectedAt: item.updatedAt, result, file });
  const name = (by: string) => bot(by) ?? by;

  const changes = flow?.phase === "returned" ? last?.feedback : undefined;
  const said = changes ?? (item.result || last?.text), attached = changes ? undefined : last?.file;
  const older = (flow?.deliveries ?? []).slice(0, changes ? undefined : -1).reverse();
  const needs = item.needs.map((id) => words.items.get(id)).filter((need): need is BoardItem => Boolean(need && need.state !== "done"));

  const buttons: ReactNode = asking ? <>
    <textarea autoFocus rows={3} dir="auto" className={WORK_TEXT} maxLength={2000} value={text} onChange={(event) => setText(event.target.value)} aria-label={t("home.feedback")} placeholder={t("home.feedback")}
      onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); setAsking(false); setText(""); requestAnimationFrame(() => again.current?.focus()); } }} />
    <div className="flex justify-end gap-2">
      <button type="button" className={SECONDARY_BUTTON} onClick={() => { setAsking(false); setText(""); }}>{t("common.cancel")}</button>
      <button type="button" className={PRIMARY_BUTTON} disabled={!text.trim()} onClick={() => act("return", text.trim())}>{t("inbox.work.sendBack")}</button>
    </div>
  </> : reviewing && manage ? (
    <div className="flex justify-end gap-2">
      <button ref={again} type="button" className={SECONDARY_BUTTON} onClick={() => setAsking(true)}>{t("inbox.work.askChanges")}</button>
      <button type="button" className={PRIMARY_BUTTON} onClick={() => act("approve")}>{t("home.approve")}</button>
    </div>
  ) : mine && flow?.phase === "assigned" ? <button type="button" className={cn(PRIMARY_BUTTON, "self-end")} onClick={() => act("accept")}>{t("home.accept")}</button>
    : mine && flow ? <>
    <HandIn value={text} onChange={(event) => setText(event.target.value)} />
    <TeamDeliverable file={file} change={setFile} />
    <button type="button" className={cn(PRIMARY_BUTTON, "self-end")} disabled={!text.trim() && !file} onClick={() => act("submit", text.trim() || file?.path)}>{t(flow.review ? "inbox.work.sendForApproval" : "home.finish")}</button>
  </> : mine ? <button type="button" className={cn(PRIMARY_BUTTON, "self-end")} onClick={() => void send({ move: "done" })}>{t("inbox.work.done")}</button>
    : ask === "question" ? <button type="button" className={cn(PRIMARY_BUTTON, "self-end")} onClick={onTalk}>{t("inbox.waits.answer")}</button>
      : movable && needsOwner(item) ? <button type="button" className={cn(PRIMARY_BUTTON, "self-end")} onClick={onReassign}>{t("inbox.work.giveOut")}</button>
        : manage && item.state === "failed" ? <button type="button" className={cn(PRIMARY_BUTTON, "self-end")} onClick={() => act("reopen")}>{t("inbox.work.again")}</button> : null;

  const rare: ReactNode[] = [
    movable && !needsOwner(item) && <Act key="move" label={t("inbox.work.giveTo")} opens onPress={onReassign} />,
    manage && settled && item.state !== "failed" && <Act key="reopen" label={t("home.reopen")} onPress={() => act("reopen")} />,
    ...older.map((one) => <div key={one.at} className="flex flex-col gap-1 px-[9px] py-2 text-ink">
      <p className="text-[13px] leading-5 text-ink-tertiary">{name(one.by)} · {workDay(one.at)}</p>
      <WorkText text={one.text} />
      {one.file && <TeamDownload file={one.file} className={FILE} />}
      {one.feedback && one !== last && <><p className="mt-1 text-[13px] leading-5 text-ink-tertiary">{t("inbox.work.changesBy", { name: one.reviewer ?? "" })}</p><WorkText text={one.feedback} /></>}
    </div>),
    manage && isPending(item) && !item.decision && <Act key="stop" label={t("home.stop")} danger onPress={() => setStopping(true)} />,
  ].filter(Boolean);

  return (
    <div ref={whole} tabIndex={-1} data-work-item={item.threadId} className="flex flex-col gap-6 pt-2 outline-none">
      <div className="px-[9px]">
        <h3 dir="auto" className={cn("text-[17px] font-medium leading-6 text-ink [overflow-wrap:anywhere]", PAGE_SIDE)}>{item.title}</h3>
            {item.state==="done" && flow?.phase==="approved" && group && <CampaignReview key={item.updatedAt} members={group.memberIds} target={{groupId:item.groupId,threadId:item.threadId}}/>}
            {reviewing && <BatchProgress key={item.updatedAt} origin={{kind:"work",groupId:item.groupId,threadId:item.threadId}}/>}
            {item.handoff?.deliveries.length ? <OutcomeRow origin={{ kind: "work", groupId: item.groupId, threadId: item.threadId }} updatedAt={item.updatedAt} /> : null}
            {last && <FindingPreview origin={{kind:"work",threadId:item.threadId,groupId:item.groupId,deliveryAt:last.at}}/>}
            {last && item.state==="done" && <RepeatSummary origin={{kind:"work",threadId:item.threadId,groupId:item.groupId,deliveryAt:last.at}}/>}
            {last && item.handoff?.deliveries.some(d=>d.feedback) && <TeachResult key={item.threadId+item.updatedAt} origin={{kind:"work",threadId:item.threadId,groupId:item.groupId,deliveryAt:last.at}} feedback={changes ? last.feedback : undefined} />}
        <p className="mt-0.5 text-[14px] leading-5 text-ink-tertiary [overflow-wrap:anywhere]"><WorkFacts item={item} words={words} /></p>
        {item.details && <div className="mt-4"><WorkText text={item.details} /></div>}
      </div>
      {botsTurn && limit}
      {item.question && <div className="px-[9px]"><WorkText text={item.question.text} /></div>}
      {(said || attached) && <div className="flex flex-col items-start gap-2 px-[9px]">
        {!changes && last && ask !== "review" && <p className="text-[13px] leading-5 text-ink-secondary">{t("inbox.work.handedIn", { name: name(last.by), date: workDay(last.at) })}</p>}
        {said && said !== attached?.path && <WorkText text={said} />}
        {attached && <TeamDownload file={attached} className={FILE} />}
        {last?.reviewer && !changes && <p className="text-[13px] leading-5 text-ink-tertiary">{t("inbox.work.approvedBy", { name: last.reviewer })}</p>}
      </div>}
      {buttons && <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3 px-[9px]">{buttons}</fieldset>}
      {problem && <p role="alert" className="px-[9px] text-[14px] leading-5 text-danger">{problem}</p>}
      <div>
        <Act label={t("inbox.work.talk")} value={group && groupDisplayName(group)} opens onPress={onTalk} />
        {needs.map((need) => <Act key={need.threadId} label={t("inbox.work.after", { title: need.title })} opens onPress={() => onOpen(need.threadId)} />)}
        {rare.length > 0 && <button type="button" data-work-more="" aria-expanded={more} onClick={() => setMore(!more)} className={COLUMN_ROW}>
          <span className="min-w-0 flex-1 truncate">{t("chat.more")}</span>
          <ChevronDown size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary", more && "rotate-180")} />
        </button>}
        {more && rare}
      </div>
      <ConfirmDialog open={stopping} title={t("home.confirm")} body={t("inbox.work.stopLine")} cancelLabel={t("inbox.work.keep")} confirmLabel={t("home.stop")} onCancel={() => setStopping(false)} onConfirm={() => { setStopping(false); act("cancel"); }} />
    </div>
  );
}
