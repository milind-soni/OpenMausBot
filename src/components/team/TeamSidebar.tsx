import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Plus, Search, Trash2, UserPlus, Users } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { useViewerEmail } from "@/lib/default-bot";
import { ensureDefaultGroup } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import { isSidebarToggle } from "@/lib/keyboard-shortcuts";
import { openRoomRow } from "@/lib/last-room-thread";
import { setSidebarDensity, useSidebarDensity } from "@/lib/sidebar-preferences";
import { openTeamSheet } from "@/lib/team-sheets";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useDirectChats } from "@/state/direct-chats";
import { openInbox, useInboxView } from "@/state/inbox";
import { openThread, type Bot, type Group } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { useTeamSide } from "@/state/team-side";
import { openBotRow, openTaskRow } from "@/state/thread-navigation";
import { botConfirmProps } from "../ArchivedBotsPanel";
import { announceArchiveNotice, archiveBotWithNotice } from "../bot-archive";
import { openCommandPalette } from "../CommandPalette";
import { ConfirmDialog } from "../ConfirmDialog";
import { useDesktopCapabilities, windowFramed } from "../DesktopCapabilities";
import { GlassBar, GlassScrollFrame, GlassScroller } from "../GlassScrollFrame";
import { forYouCount, inboxFixes } from "../inbox/inbox-view";
import { useTeamInviteLink } from "../InvitePeople";
import { LiveCallPill } from "../LiveCallPill";
import { OrganizationIdentity } from "../OrganizationIdentity";
import { PlaceTint } from "../PlaceTint";
import { roomDeleteCopy } from "../room-delete-copy";
import { SidebarPlaceStatus, useSimplePlace } from "../SidebarFooter";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { StorageNotice } from "../StorageNotice";
import { UpdateIndicator } from "../UpdateIndicator";
import { teamList, type TeamRow } from "./list";
import { ROUND_BUTTON } from "./look";
import { TeamAccount } from "./TeamAccount";
import { BotRow, GroupFace, GroupRow, PersonRow, Row, type RowActions } from "./TeamRow";
import { TeamRowMenu } from "./TeamRowMenu";

const DRAG = { WebkitAppRegion: "drag" } as React.CSSProperties, NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

/** Three tiles and a plus: the apps the team's bots can use. */
const AppsGlyph = () => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <rect x="1.75" y="1.75" width="4.75" height="4.75" rx="1.25" /><rect x="9.5" y="1.75" width="4.75" height="4.75" rx="1.25" /><rect x="1.75" y="9.5" width="4.75" height="4.75" rx="1.25" />
    <path d="M11.875 9.5v4.75M9.5 11.875h4.75" />
  </svg>
);

/** A team's list: everyone and every bot this person talks to, the newest first, and nothing else. */
export const TeamSidebar = memo(function TeamSidebar({ open, onClose, collapseToIcons = false }: { open: boolean; onClose: () => void; collapseToIcons?: boolean }) {
  const store = useStoreRef(), { dispatch } = store;
  const state = useStoreSelector((s) => ({
    bots: s.bots, groups: s.groups, instances: s.instances, selectedId: s.selectedId, activeView: s.activeView, pluginsOpen: s.pluginsOpen,
    directPeer: s.directPeer, departments: s.departmentMeta, teamName: s.config?.team?.name ?? "",
  }), sameFields);
  const { capabilities } = useDesktopCapabilities();
  const phone = useMediaQuery(PHONE_LAYOUT, false);
  const compact = !phone && (useSidebarDensity() === "icons" || collapseToIcons);
  const viewer = useViewerEmail() ?? null;
  const { team } = useTeamSide();
  const people = useTeamPeople();
  const directs = useDirectChats();
  const inbox = useInboxView();
  const needsYou = forYouCount(inbox) + inboxFixes(people?.needsYou, inbox).length;
  const invite = useTeamInviteLink();
  const place = useSimplePlace();
  const [everything, setEverything] = useState(false);
  const [menu, setMenu] = useState<{ kind: "bot" | "group"; id: string; x: number; y: number } | null>(null);
  const [deleting, setDeleting] = useState<{ bot: Bot } | { group: Group } | null>(null);
  const root = useRef<HTMLElement>(null);
  const latest = useRef({ onClose, needsYou });
  latest.current = { onClose, needsYou };

  useEffect(() => {
    if (phone || collapseToIcons) return;
    const onKey = (event: KeyboardEvent) => { if (isSidebarToggle(event)) { event.preventDefault(); setSidebarDensity(compact ? "comfortable" : "icons"); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phone, collapseToIcons, compact]);
  useEffect(() => {
    if (!open || menu || deleting) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, menu, deleting, onClose]);

  const chat = state.activeView === "chat" && !state.pluginsOpen;
  const { rows, more } = useMemo(() => (team ? teamList({
    bots: state.bots, groups: state.groups, directs, team, viewer, admin: !team.member, members: state.departments.members,
    selectedId: chat ? state.selectedId : null, everyone: (people?.people.length ?? 0) > 1 && state.departments.everyoneRemoved !== true,
  }, everything) : { rows: [], more: 0 }), [state.bots, state.groups, state.departments, state.selectedId, chat, directs, team, viewer, people, everything]);

  const leave = () => {
    if (store.state().pluginsOpen) dispatch({ type: "togglePlugins", open: false });
    latest.current.onClose();
  };
  const actions = useMemo<RowActions>(() => ({
    bot: (bot, target) => {
      leave();
      const { selectedId, activeView } = store.state();
      if (target.threadId && (target.shared || target.unread || target.waiting)) openTaskRow(dispatch, bot, target.threadId);
      else openBotRow(dispatch, bot, false, activeView === "chat" && selectedId === bot.id);
      if (bot.defaultBot && latest.current.needsYou > 0) openInbox();
    },
    group: (group) => { leave(); openRoomRow(dispatch, group, store.state(), viewer); },
    person: (peer) => { leave(); dispatch({ type: "showDirect", peer }); },
    menu: (target, x, y) => setMenu({ ...target, x, y }),
  }), [dispatch, viewer]);
  const openEveryone = async () => {
    leave();
    try {
      const { group } = await ensureDefaultGroup({ kind: "team" });
      dispatch({ type: "groupPatched", group });
      dispatch({ type: "select", id: group.id });
    } catch (error) {
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };

  const draw = (row: TeamRow) => {
    if (row.kind === "bot") return <BotRow key={row.key} bot={row.bot} chat={row.chat} needsYou={row.bot.defaultBot ? needsYou : 0} instances={state.instances}
      selected={chat && state.selectedId === row.bot.id} compact={compact} actions={actions} />;
    if (row.kind === "group") return <GroupRow key={row.key} group={row.group} bots={state.bots} instances={state.instances} selected={chat && state.selectedId === row.group.id} compact={compact} actions={actions} />;
    if (row.kind === "everyone") return <Row key={row.key} data-default-group="team" face={<GroupFace />} name={t("team.defaultGroup.teamHub")} compact={compact} onOpen={() => void openEveryone()} />;
    const person = people?.people.find((candidate) => candidate.email === row.direct.email);
    return person && <PersonRow key={row.key} person={person} direct={row.direct} selected={state.activeView === "direct" && !state.pluginsOpen && state.directPeer === person.email} compact={compact} actions={actions} />;
  };

  const target = menu?.kind === "bot" ? state.bots.find((bot) => bot.id === menu.id) : undefined;
  const room = menu?.kind === "group" ? state.groups.find((group) => group.id === menu.id) : undefined;
  const archive = (bot: Bot) => void archiveBotWithNotice(bot, { bots: state.bots, selectedId: state.selectedId, dispatch, showThreads: false, notify: announceArchiveNotice });

  const framed = windowFramed(capabilities), draggable = capabilities.windowChrome !== "native";
  const lights = capabilities.windowChrome === "mac-inset" && !framed;
  const plus: SidebarMenuItem[] = [
    { key: "bot", label: t("sidebar.newBotSimple"), icon: <Plus size={16} />, onSelect: () => dispatch({ type: "newBot" }) },
    { key: "group", label: t("sidebar.newChannel.title"), icon: <Users size={16} />, onSelect: () => openTeamSheet({ kind: "group" }) },
    ...(invite ? [{ key: "invite", label: t("sidebar.invitePeople"), icon: <UserPlus size={16} />, separatorBefore: true, onSelect: () => void openExternalLink(invite) }] : []),
  ];
  const apps = t("sidebar.nav.apps");
  return (
    <aside ref={root} data-look="sidebar" data-sidebar-root={!phone || open ? "" : undefined} tabIndex={-1} aria-label={t("sidebar.aria")} data-native-view-overlay="" data-sidebar="" data-team-sidebar=""
      className={cn("relative flex h-full shrink-0 flex-col border-e-[0.5px] border-edge bg-panel outline-none max-md:[--scroll-fade-surface:var(--color-app)]", compact ? "w-[72px]" : "w-[280px]",
        "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-full max-md:bg-app max-md:transition-transform max-md:duration-200", open ? "max-md:translate-x-0" : "max-md:-translate-x-full")}>
      <GlassScrollFrame className="flex-1" fade><PlaceTint />
        <GlassBar edge="top" className="z-20">
          <div data-sidebar-top-row="team" style={draggable ? DRAG : undefined} className={cn("flex px-4 pt-3", compact ? cn("flex-col items-center gap-2 pb-3", lights && "pt-12") : "h-16 items-start gap-2.5")}>
            {!compact && (lights ? <span aria-hidden="true" data-traffic-light-space="" className="w-[72px] shrink-0" />
              : <span className="flex h-9 min-w-0 items-center truncate ps-[5px] text-[15px] leading-5 text-ink">{state.teamName}</span>)}
            <div data-sidebar-top-buttons="" style={draggable ? NO_DRAG : undefined} className={cn("flex shrink-0 gap-2.5", compact ? "flex-col" : "ms-auto")}>
              <button type="button" onClick={openCommandPalette} aria-label={t("sidebar.search")} title={t("sidebar.search")} data-sidebar-search="" className={ROUND_BUTTON}><Search size={16} aria-hidden="true" /></button>
              <SidebarPopoverMenu items={plus} ariaLabel={t("sidebar.new")} triggerTitle={t("sidebar.new")} align={compact ? "start" : "end"} triggerClassName={ROUND_BUTTON} renderTrigger={() => <Plus size={18} aria-hidden="true" />} />
            </div>
          </div>
          <OrganizationIdentity compact={compact} />
        </GlassBar>
        <GlassScroller className="overscroll-y-none px-3 [scrollbar-width:none]">
          <nav aria-label={t("palette.bots")} data-team-list="" className="flex flex-col gap-1 pb-3">
            {rows.map(draw)}
            {more > 0 && !compact && <button type="button" data-team-more={more} onClick={() => setEverything(true)}
              className="flex h-9 items-center rounded-xl ps-[57px] text-start text-[14px] leading-5 text-ink-tertiary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:h-11">{t("teamList.more", { count: more })}</button>}
          </nav>
        </GlassScroller>
        <GlassBar edge="bottom">
          <LiveCallPill currentBotId={chat ? state.selectedId : null} iconOnly={compact} onOpen={(botId, threadId) => { leave(); openThread(dispatch, { botId, threadId }, store.state(), false); }} />
          <div data-sidebar-footer="team" className="px-4 pb-4 pt-2 max-md:pb-[max(1rem,env(safe-area-inset-bottom))]">
            {!compact && <><SidebarPlaceStatus place={place} className="mb-2 px-1" /><StorageNotice className="mb-2 px-1" /></>}
            <div className={cn("flex items-center gap-2.5", compact && "flex-col-reverse")}>
              <div className={cn("min-w-0", !compact && "flex-1")}><TeamAccount compact={compact} onNavigate={leave} /></div>
              <UpdateIndicator />
              <button type="button" data-tour="nav-apps" data-sidebar-nav="apps" aria-label={apps} title={apps} aria-pressed={state.pluginsOpen}
                onClick={() => { onClose(); dispatch({ type: "togglePlugins", open: !state.pluginsOpen }); }} className={ROUND_BUTTON}><AppsGlyph /></button>
            </div>
          </div>
        </GlassBar>
      </GlassScrollFrame>
      {menu && (target || room) && <TeamRowMenu key={`${menu.kind}:${menu.id}`} target={target ? { x: menu.x, y: menu.y, bot: target } : { x: menu.x, y: menu.y, group: room! }}
        lastBot={state.bots.filter((bot) => !bot.hidden).length <= 1} onArchive={archive} onDelete={setDeleting} onClose={() => setMenu(null)} />}
      <ConfirmDialog {...botConfirmProps(deleting && "bot" in deleting ? { kind: "delete", bot: deleting.bot } : null, state.bots, {
        archive: () => {}, remove: (bot) => { setDeleting(null); dispatch({ type: "deleteBot", botId: bot.id }); },
        archiveInstead: people?.admin ? (bot) => { setDeleting(null); archive(bot); } : undefined,
      })} onCancel={() => setDeleting(null)} returnFocusRef={root} />
      <ConfirmDialog open={deleting !== null && "group" in deleting} {...roomDeleteCopy(deleting && "group" in deleting ? deleting.group : { name: "" })} icon={<Trash2 size={18} />}
        returnFocusRef={root} onCancel={() => setDeleting(null)} onConfirm={() => { if (deleting && "group" in deleting) dispatch({ type: "deleteGroup", groupId: deleting.group.id }); setDeleting(null); }} />
    </aside>
  );
});
