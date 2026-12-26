import { useRef, useState } from "react";
import { ArrowLeftRight, CircleCheck, FolderOpen, LifeBuoy, LogOut, Settings, UserRound, UsersRound, Zap } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { usePlaces } from "@/lib/places";
import { profileForSession } from "@/lib/session";
import { api } from "@/state/api";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { openInboxWork, useInboxPanel } from "@/state/inbox";
import { useTeamPeople } from "@/state/team-people";
import { accountMenuItems, AccountsSheet, useAccounts } from "../AccountMenu";
import { InitialsAvatar } from "../Avatar";
import { SignOutConfirm } from "../lazy-views";
import { useAutomationsNeedYou } from "../SidebarFooterNav";
import { useSimplePlace } from "../SidebarFooter";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import {
  accountDot, accountLabel, helpMenuItems, profileInitials, profileLabel, simpleUpdateTop, switchPlaceOffered, updateHasButton, updateNoteworthy,
  useHelpActions, useSessionState, useUpdateEntry,
} from "../SidebarProfileMenu";
import { PersonFace } from "../TeamOwner";
import { FACE } from "./TeamRow";

const ROLES = { owner: "sidebar.menu.role.owner", admin: "sidebar.menu.role.admin", member: "sidebar.menu.role.member" } as const;
const roleWord = (role: string | undefined) => (role && role in ROLES ? t(ROLES[role as keyof typeof ROLES]) : "");
const DOT = { danger: "bg-danger", accent: "bg-accent" } as const;

export function TeamAccount({ compact, onNavigate }: { compact: boolean; onNavigate: () => void }) {
  const { cloudHome, configProfile, teamName, activeView } = useStoreSelector((state) => ({
    cloudHome: state.config?.cloudHome === true, configProfile: state.config?.profile, teamName: state.config?.team?.name ?? "", activeView: state.activeView,
  }), sameFields);
  const dispatch = useStoreDispatch();
  const people = useTeamPeople();
  const session = useSessionState();
  const accounts = useAccounts();
  const place = useSimplePlace();
  const places = usePlaces();
  const update = useUpdateEntry(cloudHome);
  const automationsNeedYou = useAutomationsNeedYou();
  const workOpen = Boolean(useInboxPanel().teamWork);
  const [signingOut, setSigningOut] = useState(false);
  const trigger = useRef<HTMLSpanElement>(null);
  const help = useHelpActions(() => trigger.current?.closest("button")?.focus());

  const profile = profileForSession(configProfile, session);
  const name = profileLabel(profile), initials = profileInitials(profile);
  const me = people?.me && { ...people.me, pictureUrl: profile?.avatarUrl ?? people.me.pictureUrl };
  const face = (size: number) => me ? <PersonFace person={me} size={size} /> : <InitialsAvatar initials={initials} avatarUrl={profile?.avatarUrl} size={size} fontSize={Math.round(size * 0.39)} fallback={initials === "?" ? <UserRound size={16} aria-hidden="true" /> : undefined} />;
  const raised = update ? simpleUpdateTop(update) : null;
  const go = (run: () => void) => () => { onNavigate(); run(); };
  const signOut = !accounts.view?.active && !window.ogb && session?.kind === "session";
  const last: SidebarMenuItem[] = [
    ...(switchPlaceOffered(places) && window.ogb?.workspaces && place.switchable
      ? [{ key: "switch-place", label: t("sidebar.menu.switchPlace"), icon: <ArrowLeftRight size={16} />, onSelect: place.openMenu }] : []),
    ...accountMenuItems(accounts),
    ...(signOut ? [{ key: "sign-out", label: t("accounts.signOut"), icon: <LogOut size={16} />, onSelect: () => setSigningOut(true) }] : []),
  ];
  const items: SidebarMenuItem[] = [
    { key: "account", label: name, subtitle: [teamName, roleWord(people?.me?.role)].filter(Boolean).join(" · "), icon: face(32), large: true,
      onSelect: go(() => dispatch({ type: "toggleAppSettings", open: true, section: "account" })) },
    ...(update && raised ? [{ ...update.item, label: raised.label, value: raised.action, subtitle: undefined, separatorBefore: true }] : []),
    ...(people?.admin ? [{ key: "team", label: t("teamHome.title"), icon: <UsersRound size={16} />, active: activeView === "team", separatorBefore: true, onSelect: go(() => dispatch({ type: "showTeam" })) }] : []),
    { key: "automations", label: t("sidebar.nav.automations"), icon: <Zap size={16} />, active: activeView === "routines", attention: automationsNeedYou, separatorBefore: !people?.admin, onSelect: go(() => dispatch({ type: "showRoutines", view: "list" })) },
    { key: "work", label: t("inbox.work.title"), icon: <CircleCheck size={16} />, active: workOpen, onSelect: go(() => openInboxWork()) },
    { key: "team-files", label: t("teamFiles.title"), icon: <FolderOpen size={16} />, active: activeView === "team-files", onSelect: go(() => dispatch({ type: "showTeamFiles" })) },
    { key: "settings", label: t("sidebar.menu.settings"), icon: <Settings size={16} />, onSelect: go(() => dispatch({ type: "toggleAppSettings", open: true, section: "overview" })) },
    { key: "support", label: t("sidebar.menu.helpShort"), icon: <LifeBuoy size={16} />, submenu: helpMenuItems({ update: raised ? null : update?.item ?? null, ...help.actions }), onSelect: () => {} },
    ...last.map((item, at) => (at === 0 ? { ...item, separatorBefore: true } : item)),
  ];
  const news = update && updateNoteworthy(update.phase, update.pending) && !updateHasButton(update.phase);
  const dot = accountDot({ automationsNeedYou, update: news ? (update.phase === "error" ? "failed" : "news") : null, move: null });
  return (
    <>
      <SidebarPopoverMenu width={248} items={items} ariaLabel={name} triggerLabel={accountLabel(name, { automationsNeedYou, update: news ? update.label : null })}
        triggerClassName={cn("-my-1 -ms-1 rounded-xl p-1 outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus", compact ? "-me-1 shrink-0" : "w-[calc(100%+4px)] min-w-0 pe-2")}
        triggerTour={place.switchable ? "server-switcher" : undefined}
        renderTrigger={() => (
          <span ref={trigger} data-sidebar-account="" className="flex min-w-0 items-center gap-[11px] touch:min-h-11">
            <span className="relative flex shrink-0">
              {face(FACE)}
              {dot && <span aria-hidden="true" data-account-dot={dot} className={cn("absolute -end-0.5 -top-0.5 size-2.5 rounded-full border-2 border-panel", DOT[dot])} />}
            </span>
            {!compact && <span className="truncate text-start text-[15px] leading-5 text-ink">{name}</span>}
          </span>
        )} />
      {help.dialog}
      {signingOut && <SignOutConfirm browser here={place.current?.name ?? teamName} cloud={null} onClose={() => setSigningOut(false)}
        onConfirm={() => api("/api/auth/logout", { method: "POST" }).finally(() => location.reload())} />}
      {accounts.sheet && <AccountsSheet adding={accounts.sheet.email} note={accounts.sheet.note} onClose={accounts.closeSheet} />}
    </>
  );
}
