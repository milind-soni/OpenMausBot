import { useEffect, useRef, useState } from "react";
import { MoreHorizontal, Plus, Trash2, Users, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { groupDisplayName } from "@/lib/group-name";
import { jevRoomRoutingOn, effectiveDefaultResponder } from "@/lib/group-routing";
import { t } from "@/lib/i18n";
import { closeRoomPanel } from "@/lib/room-panel";
import { chosenResponder, responderChoice, type ResponderChoice } from "@/lib/room-responder";
import { ApiError } from "@/state/api";
import { api, type Bot, type Group } from "@/state/store";
import { sameItems, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { ROOM_NAME_MAX } from "../../../shared/new-room";
import { choiceItem, QuietMenu } from "../bot-access/ShareControls";
import { sidePanelCls, useSidePanelLeave } from "../bot-panel/side-panel";
import { ConfirmDialog } from "../ConfirmDialog";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import { BotChoices, groupableBots, toggled } from "./BotChoices";
import { BotFace } from "./BotFace";
import { groupReaders } from "./group-intro";
import { InlineText } from "./InlineText";
import { untouchedChief } from "./list";
import { GROUP_LABEL, PAGE_SIDE, ROUND_BUTTON } from "./look";
import { Sheet } from "./Sheet";
import { TeamHeader } from "./TeamHeader";

/** The longest description the server takes. */
const ABOUT_MAX = 120;
const ROW = "flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-[9px] py-1 text-start text-[15px] leading-5 text-ink touch:min-h-12";

function useSaveBots(group: Group) {
  const dispatch = useStoreDispatch();
  return async (memberIds: string[]) => {
    const { group: saved } = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ memberIds }) });
    dispatch({ type: "groupPatched", group: saved });
  };
}

function AddBots({ group, members, bots, onClose }: { group: Group; members: Bot[]; bots: Bot[]; onClose: () => void }) {
  const team = useStoreSelector((state) => state.config?.team?.name) ?? "";
  const save = useSaveBots(group);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), []);
  const add = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await save([...group.memberIds, ...picked]);
      onClose();
    } catch (cause) {
      setBusy(false);
      setProblem(t(cause instanceof ApiError && cause.status === 400 ? "room.create.apart" : "room.bots.failed"));
    }
  };
  return (
    <Sheet title={t("room.bots.add")} onClose={onClose} data={{ "data-group-add-bots": "" }} action={{ label: t("common.add"), disabled: busy || !picked.size, onPress: () => void add() }}>
      <BotChoices search={search} bots={bots} picked={picked} onToggle={(id) => { setProblem(null); setPicked(toggled(picked, id)); }} />
      <p role={problem ? "alert" : undefined} className={cn("-mb-2.5 mt-3.5 text-pretty text-center text-[13px] leading-5", problem ? "text-danger" : "text-ink-tertiary")}>
        {problem ?? groupReaders([...members, ...bots.filter((bot) => picked.has(bot.id))], team)}
      </p>
    </Sheet>
  );
}

function Bots({ group, members, shown, edits, onRemoved }: { group: Group; members: Bot[]; shown: Bot[]; edits: boolean; onRemoved: () => void }) {
  const all = useStoreSelector((state) => state.bots);
  const save = useSaveBots(group);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const others = groupableBots(all).filter((bot) => !group.memberIds.includes(bot.id) && (group.memberIds.length > 0 || !bot.onlyPeopleAdded));
  const last = shown.length === 1 && members.length === group.memberIds.length;
  const remove = async (bot: Bot) => {
    setProblem(null);
    try { await save(group.memberIds.filter((id) => id !== bot.id)); onRemoved(); }
    catch (cause) { setProblem(cause instanceof ApiError && cause.status === 409 ? t("room.bots.busy", { bot: bot.name }) : t("room.bots.failed")); }
  };
  return (
    <section aria-label={t("room.bots")}>
      <h3 className={cn(GROUP_LABEL, "mb-1")}>{t("room.bots")}</h3>
      <ul>
        {shown.map((bot) => (
          <li key={bot.id} data-group-bot={bot.id} className={ROW}>
            <BotFace bot={bot} label="" animated={false} />
            <span dir="auto" className={cn("min-w-0 flex-1 truncate", PAGE_SIDE)}>{bot.name}</span>
            {edits && !last && (
              <button type="button" aria-label={t("room.bots.remove", { bot: bot.name })} title={t("room.bots.remove", { bot: bot.name })} onClick={() => void remove(bot)}
                className="-me-1.5 flex size-8 shrink-0 items-center justify-center rounded-full text-ink-tertiary outline-none hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:size-10"><X size={16} aria-hidden="true" /></button>
            )}
          </li>
        ))}
      </ul>
      {edits && others.length > 0 && (
        <button type="button" data-group-add="" onClick={() => setAdding(true)} className={cn(ROW, "text-ink-secondary outline-none hover:bg-ink/[0.045] hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus")}>
          <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-full bg-ink/[0.08]"><Plus size={16} /></span>{t("room.bots.add")}
        </button>
      )}
      {problem && <p role="alert" className="px-[9px] pt-1 text-[13px] leading-5 text-danger">{problem}</p>}
      {adding && <AddBots group={group} members={members} bots={others} onClose={() => setAdding(false)} />}
    </section>
  );
}

function WhoAnswers({ group, members }: { group: Group; members: Bot[] }) {
  const dispatch = useStoreDispatch();
  const picks = useStoreSelector((state) => jevRoomRoutingOn(state.config));
  const responder = effectiveDefaultResponder(group, members), current = responderChoice(responder);
  const choices: Array<[ResponderChoice, string]> = [
    ["mentions", t("room.answers.mentions")],
    ...members.map((bot): [ResponderChoice, string] => [`member:${bot.id}`, bot.name]),
    ...(members.length > 1 ? [["everyone", t("room.answers.everyone")] as [ResponderChoice, string]] : []),
    ...(current === "auto" || (picks && members.length > 1) ? [["auto", t("room.answers.auto")] as [ResponderChoice, string]] : []),
  ];
  const shown = choices.find(([choice]) => choice === current)?.[1] ?? "";
  return (
    <div data-group-answers="" className={cn(ROW, "justify-between")}>
      <span className="shrink-0">{t("room.answers")}</span>
      <span className="-me-2 flex min-w-0"><QuietMenu label={`${t("room.answers")}, ${shown}`} shown={shown} className="text-[15px] leading-5 text-ink-tertiary hover:text-ink touch:min-h-10"
        items={choices.map(([choice, name]) => choiceItem(choice, name, choice === current, () => {
          if (choice !== current) dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder: chosenResponder(choice, responder) } });
        }))} /></span>
    </div>
  );
}

/** A group chat's own panel: what it is called and for, the bots in it, who answers and who can read it. The server takes
 * changes to a group from admins and from whoever made it, so anybody else sees it as it is. */
export function TeamGroupPanel({ group, overlay = false }: { group: Group; overlay?: boolean }) {
  const dispatch = useStoreDispatch();
  const team = useStoreSelector((state) => state.config?.team?.name) ?? "";
  const members = useStoreSelector((state) => group.memberIds.flatMap((id) => state.bots.find((bot) => bot.id === id) ?? []), sameItems);
  const shown = members.filter((bot) => !untouchedChief(bot) || (group.defaultResponder.kind === "member" && group.defaultResponder.botId === bot.id));
  const title = groupDisplayName(group), manages = useTeamPeople()?.admin === true || group.youManage === true, edits = manages && !group.defaultKind;
  const [deleting, setDeleting] = useState(false);
  const panel = useRef<HTMLElement>(null);
  useSidePanelLeave(panel);
  useEffect(() => {
    const dialog = panel.current;
    dialog?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (dialog && event.target instanceof Node && !dialog.contains(event.target)) return;
      event.preventDefault();
      closeRoomPanel({ refocus: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const patch = (change: { name: string } | { description: string }) => dispatch({ type: "patchGroup", groupId: group.id, patch: change });
  const readers = groupReaders(group.defaultKind === "team" || members.length < group.memberIds.length ? [] : members, team);
  const about = group.description?.trim() ?? "";
  return (
    <aside ref={panel} role="dialog" aria-label={title} tabIndex={-1} data-room-panel="" className={sidePanelCls(overlay, "team")}>
      <TeamHeader end={<>
        {edits && <SidebarPopoverMenu ariaLabel={t("chat.more")} triggerTitle={t("chat.more")} triggerClassName="rounded-full" align="end"
          renderTrigger={() => <span data-group-more="" className={ROUND_BUTTON}><MoreHorizontal size={16} aria-hidden="true" /></span>}
          items={[{ key: "delete", label: t("sidebar.room.deleteChannel"), icon: <Trash2 size={16} />, onSelect: () => setDeleting(true) }]} />}
        <button type="button" data-panel-close="" aria-label={t("botSettings.simple.close")} title={t("botSettings.simple.close")} onClick={() => closeRoomPanel({ refocus: true })} className={ROUND_BUTTON}><X size={16} aria-hidden="true" /></button>
      </>} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-6">
        <div className="flex flex-col items-center px-2 text-center">
          <span aria-hidden="true" className="flex size-[72px] items-center justify-center rounded-full bg-raised text-ink-secondary"><Users size={28} strokeWidth={1.75} /></span>
          <h2 id="room-panel-title" className="mt-2 flex w-full justify-center">
            {edits
              ? <InlineText data-edit="name" value={group.name} name={t("sidebar.newChannel.name")} required maxLength={ROOM_NAME_MAX} className="text-center text-[17px] font-medium leading-6 text-ink" onSave={(name) => patch({ name })} />
              : <span dir="auto" className="px-2 py-0.5 text-[17px] font-medium leading-6 text-ink [overflow-wrap:anywhere]">{title}</span>}
          </h2>
          {edits
            ? <InlineText data-edit="about" value={about} name={t("room.about.name")} placeholder={t("room.about.add")} maxLength={ABOUT_MAX} className="text-center text-[14px] leading-5 text-ink-tertiary" onSave={(description) => patch({ description })} />
            : about && <p dir="auto" className="px-2 py-0.5 text-pretty text-[14px] leading-5 text-ink-tertiary [overflow-wrap:anywhere]">{about}</p>}
        </div>
        <div className="mt-6 flex flex-col gap-6">
          {(shown.length > 0 || (edits && group.memberIds.length === 0)) && <Bots group={group} members={members} shown={shown} edits={edits} onRemoved={() => panel.current?.focus()} />}
          {manages && shown.length > 0 && <WhoAnswers group={group} members={shown} />}
          <p data-group-readers="" className="px-[9px] text-pretty text-[13px] leading-5 text-ink-tertiary">{readers}</p>
        </div>
      </div>
      <ConfirmDialog open={deleting} title={t("room.delete.title", { name: group.name })} body={t("room.delete.body")} confirmLabel={t("sidebar.room.deleteChannel")}
        onCancel={() => setDeleting(false)} onConfirm={() => { setDeleting(false); closeRoomPanel(); dispatch({ type: "deleteGroup", groupId: group.id }); }} />
    </aside>
  );
}
