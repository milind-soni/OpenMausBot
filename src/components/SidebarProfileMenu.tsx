import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Archive,
  ArrowDownToLine,
  ArrowLeftRight,
  Check,
  CreditCard,
  Cloud,
  FolderOpen,
  Info,
  HelpCircle,
  Keyboard,
  Laptop,
  LifeBuoy,
  Loader2,
  LogOut,
  Megaphone,
  MessageSquare,
  QrCode,
  Sparkles,
  FolderTree,
  Hamburger,
  RefreshCw,
  Rocket,
  Settings as SettingsIcon,
  Smartphone,
  UserPlus,
  UserRound,
  UsersRound,
  Zap,
} from "lucide-react";

import { accountMenuItems, AccountsSheet, useAccounts } from "./AccountMenu";
import { accountLine, useAccountSummary } from "./settings/account-summary";
import { usePhonePlaceState, type PhonePlaceState } from "./settings/phone-status";
import { useSettingsPlace } from "./settings/settings-place";
import { AccountMoveStatus, useAccountMove, type AccountMoveKind } from "./AccountMove";
import { InitialsAvatar } from "./Avatar";
import { AboutDialog, SignOutConfirm } from "./lazy-views";
import { CloudTile } from "./cloud-buy/parts";
import { usageBridge } from "./CloudUsageMeter";
import { useCloudPlanSnapshot } from "./CloudTrialNotice";
import type { WorkspacePlace } from "./DesktopWorkspaceSwitcher";
import { railShown, usePlaces } from "@/lib/places";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useAutomationsNeedYou } from "./SidebarFooterNav";
import { useCloudFilesReady } from "@/lib/cloud-files";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { api, type Action, type AppSettingsSection } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { serverCheckPhase, serverUpdateRow, type ServerUpdateCheck, type ServerUpdatePhase } from "@/lib/server-update";
import type { CloudAccountBridge, CloudAccountState } from "../../electron/cloud-account.mjs";
import { updaterMessage, useUpdaterState, type UpdaterState } from "@/lib/updater";
import { productName } from "../lib/brand";
import { cloudColor } from "@/lib/cloud-look";
import { cn } from "@/lib/cn";
import { includedUsePercent, meterPercent, resetLine } from "@/lib/usage-meter";
import type { CloudPlanSnapshot } from "../../electron/cloud-account.mjs";
import { activeLocale, t } from "@/lib/i18n";
import { createTeamAction } from "@/lib/teams-whats-new";
import { WHATS_NEW_SOURCES } from "@/lib/whats-new";
import type { LocaleKey } from "@/locales";
import { useTeamPeople } from "@/state/team-people";
import { useTeamInviteLink } from "./InvitePeople";
import { FEEDBACK_URL, HELP_CENTER_URL, RELEASES_URL, appVersion, openExternalLink } from "@/lib/app-links";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { cloudPlanLabel } from "@/lib/cloud-plan";
import { shortcutLabel } from "./ShortcutHint";
import { useAnnouncements } from "./announcements/use-announcements";
import { useOtherServerName } from "@/lib/other-server"; import { useFeature } from "@/lib/use-feature";
import { isOwnerOrAdmin, profileForSession, readSessionState, type SessionState } from "@/lib/session";
import {
  cloudPhoneDestination,
  phonePairingSettingsAction,
  phonePairNowAction,
  type CloudPhoneDestination,
  type PhoneDestination,
} from "@/lib/phone-pairing";

export function profileInitials(profile?: { name?: string; email?: string }): string {
  const name = profile?.name?.trim();
  if (name) {
    const words = name.split(/\s+/);
    return words
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join("");
  }
  const email = profile?.email?.trim();
  return email ? email[0]!.toUpperCase() : "?";
}

export function profileLabel(profile?: { name?: string; email?: string }): string {
  return profile?.name?.trim() || profile?.email?.trim() || t("sidebar.profile.you");
}

export type UpdatePhase =
  | UpdaterState["status"]
  | "up-to-date"
  // only a self-hosted server's check reports a release it cannot install itself
  | "available"
  // or that it already runs a newer version than this page
  | "reload";

export function updatePhase(state: UpdaterState | null, upToDate: boolean): UpdatePhase {
  const status = state?.status ?? "idle";
  if (status !== "idle") return status;
  return upToDate ? "up-to-date" : "idle";
}

export function updateLabel(phase: UpdatePhase, state: UpdaterState | null): string {
  switch (phase) {
    case "downloading":
      return state?.percent == null
        ? t("sidebar.update.startingDownload")
        : t("sidebar.update.downloading", { percent: Math.round(state.percent) });
    case "preparing":
      return t("sidebar.update.preparing");
    case "downloaded":
      return (
        state?.installMode === "handoff"
          ? t("sidebar.update.readyInstall", { app: productName(), version: state?.version ?? "" })
          : t("sidebar.update.ready", { app: productName(), version: state?.version ?? "" })
      ).replace("  ", " ");
    case "installing":
      return (
        updaterMessage(state) ||
        (state?.installMode === "handoff"
          ? t("sidebar.update.openingTerminal")
          : t("sidebar.update.installing"))
      );
    case "checking":
      return t("sidebar.update.checking");
    case "handed-off":
      return t("sidebar.update.handedOff");
    case "error":
      return updaterMessage(state)?.trim() || t("sidebar.update.failed");
    case "up-to-date":
      return t("sidebar.update.upToDate");
    default:
      return t("sidebar.update.check");
  }
}

export function updateBusy(phase: UpdatePhase, pending = false): boolean {
  return pending || phase === "checking" || phase === "downloading" || phase === "preparing" || phase === "installing";
}

function UpdateIcon({ phase, pending, size = 18 }: { phase: UpdatePhase; pending: boolean; size?: number }) {
  if (updateBusy(phase, pending)) return <Loader2 size={size} className="animate-spin" />;
  if (phase === "up-to-date") return <Check size={size} />;
  if (phase === "downloaded") return <ArrowDownToLine size={size} />;
  return <RefreshCw size={size} />;
}

export function updateHasButton(phase: UpdatePhase): boolean {
  return phase === "downloading" || phase === "preparing" || phase === "downloaded" || phase === "installing";
}

export function updateNoteworthy(phase: UpdatePhase, pending = false): boolean {
  return pending || (phase !== "idle" && phase !== "up-to-date" && phase !== "checking");
}

interface UpdateEntry {
  item: SidebarMenuItem;
  phase: UpdatePhase;
  pending: boolean;
  label: string;
  source?: "desktop" | "server";
  installMode?: string;
}

/** The update a Simple account menu raises to its top row: one waiting to be installed, or one that failed. */
export function simpleUpdateTop(entry: Pick<UpdateEntry, "phase" | "source" | "installMode"> | null): { label: string; action: string } | null {
  const ready = () => t("sidebar.update.readyShort");
  if (entry?.source === "desktop") {
    if (entry.phase === "downloaded") return { label: ready(), action: t(entry.installMode === "handoff" ? "sidebar.update.installAction" : "sidebar.update.restartAction") };
    if (entry.phase === "error") return { label: t("sidebar.update.failedShort"), action: t("sidebar.update.retryAction") };
  }
  if (entry?.source === "server") {
    if (entry.phase === "available") return { label: ready(), action: t("sidebar.update.installAction") };
    if (entry.phase === "reload") return { label: ready(), action: t("sidebar.update.restartAction") };
  }
  return null;
}

export function useUpdateItem(): UpdateEntry | null {
  const state = useUpdaterState();
  const updater = window.ogb?.updater;
  const [pending, setPending] = useState(false);
  const [checkedAt, setCheckedAt] = useState(0);
  const status = state?.status ?? "idle";

  useEffect(() => setPending(false), [status]);

  const upToDate = Boolean(checkedAt) && (!state || state.status === "idle") && Date.now() - checkedAt < 3000;
  useEffect(() => {
    if (!upToDate) return;
    const timer = setTimeout(() => setCheckedAt(0), 3000);
    return () => clearTimeout(timer);
  }, [upToDate]);

  if (!updater || !state) return null;

  const phase = updatePhase(state, upToDate);
  const label = updateLabel(phase, state);
  return {
    phase,
    pending,
    label,
    source: "desktop",
    installMode: state.installMode,
    item: {
      key: "update",
      label,
      icon: <UpdateIcon phase={phase} pending={pending} />,
      disabled: updateBusy(phase, pending) || state?.retryable === false,
      keepOpen: true,
      attention: phase === "downloaded" || phase === "error",
      attentionTone: phase === "error" ? "danger" : "accent",
      onSelect: () => {
        if (phase === "downloaded") {
          setPending(true);
          return void updater.install();
        }
        setCheckedAt(Date.now());
        void updater.check();
      },
    },
  };
}

/** Without the packaged app's updater the server cannot replace itself, so the row says whether a newer release exists and how to install it. */
export function useServerUpdateItem(enabled: boolean): UpdateEntry | null {
  const [phase, setPhase] = useState<ServerUpdatePhase>("idle");
  const [check, setCheck] = useState<ServerUpdateCheck | null>(null);
  const otherServer = useOtherServerName(enabled);

  useEffect(() => {
    if (phase !== "up-to-date") return;
    const timer = setTimeout(() => setPhase("idle"), 3000);
    return () => clearTimeout(timer);
  }, [phase]);

  if (!enabled) return null;
  const row = serverUpdateRow(phase, check, appVersion(), otherServer);
  return {
    phase,
    pending: false,
    label: row.label,
    source: "server",
    item: {
      key: "update",
      label: row.label,
      subtitle: row.subtitle,
      icon: <UpdateIcon phase={phase} pending={false} />,
      disabled: phase === "checking",
      keepOpen: true,
      attention: phase === "available" || phase === "reload" || phase === "error",
      attentionTone: phase === "error" ? "danger" : "accent",
      onSelect: () => {
        if (phase === "available" && check?.releaseUrl) return void openExternalLink(check.releaseUrl);
        if (phase === "reload") return window.location.reload();
        setPhase("checking");
        void api<ServerUpdateCheck>("/api/updates/check?fresh=1", { timeoutMs: 20_000 })
          .then((next) => {
            setCheck(next);
            setPhase(serverCheckPhase(next));
          })
          .catch(() => setPhase("error"));
      },
    },
  };
}

export function useCloudPhoneDestination(enabled: boolean): { cloud: CloudPhoneDestination; bridge?: CloudAccountBridge } {
  const bridge = enabled && !window.ogb?.remoteClient?.active ? window.ogb?.cloudAccount : undefined;
  const [account, setAccount] = useState<CloudAccountState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let active = true, updated = false;
    const unsubscribe = bridge.onState((next) => { updated = true; if (active) setAccount(next); });
    void bridge.state().then((next) => { if (active && !updated) setAccount(next); }).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, [bridge]);
  return bridge ? { cloud: cloudPhoneDestination(account), bridge } : { cloud: null };
}

export function selectPhoneDestination(destination: PhoneDestination, { bridge, dispatch }: { bridge?: Pick<CloudAccountBridge, "connectHomeForPhone">; dispatch: (action: Action) => void }): void {
  if (destination.id !== "cloud" || !bridge) {
    dispatch(phonePairingSettingsAction());
    return;
  }
  void bridge.connectHomeForPhone().catch(() => dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" }));
}

/** The menu row's line under Devices: where a phone goes and how it is doing there, in a few words. */
export function phoneDevicesSubtitle(state: PhonePlaceState, place: string): string {
  switch (state.kind) {
    case "paired": return t("sidebar.menu.phoneDevices.paired", { count: state.count, place });
    case "attention": return t("sidebar.menu.phoneDevices.attention", { place });
    case "managed": return t("policy.managedBy", { organization: state.organization });
    case "chat-only": return t("remote.serverPairing.scope.client");
    case "portal": return t("sidebar.menu.phoneDevices.portal");
    default: return t("sidebar.menu.phoneDevices.notSetUp", { place });
  }
}

export function phoneDevicesItem(state: PhonePlaceState, place: string, onSelect: () => void): SidebarMenuItem {
  const dot = state.kind === "paired" && state.connected ? "bg-success" : state.kind === "attention" ? "bg-warning" : null;
  return {
    key: "phone-devices",
    label: t("settings.page.devices"),
    subtitle: phoneDevicesSubtitle(state, place),
    icon: <Smartphone size={16} />,
    trailing: dot ? <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} /> : undefined,
    onSelect,
  };
}

/** Under Devices: straight to the code a phone scans. Not where this place can't pair a phone. */
export function connectPhoneItem(state: PhonePlaceState, onSelect: () => void): SidebarMenuItem | null {
  if (state.kind === "managed" || state.kind === "chat-only" || state.kind === "portal") return null;
  return { key: "connect-phone", label: t("sidebar.menu.connectPhone"), icon: <QrCode size={16} />, onSelect };
}

/** Which of Automations, Files and Published apps Simple's account menu lists. Beside the foot's or the rail's
 * SidebarQuietBar it leaves out Automations and the one of Files or Published apps that the bar opens. */
export function simpleMenuPlaces({ quietBar, filesReady }: { quietBar: boolean; filesReady: boolean }) {
  return { automations: !quietBar, files: filesReady && !quietBar, publishedApps: filesReady || !quietBar };
}

export function toolMenuItems({ activeView, automationsNeedYou, onAutomations, onTeamMap, onCreateTeam, onFiles, onPublishedApps, onSkillBurgers, onTeamFiles, archived }: {
  activeView: string;
  automationsNeedYou: boolean;
  /** left out where Simple's foot has its own Automations */
  onAutomations?: () => void;
  /** set only on a team */
  onTeamMap?: () => void;
  /** set only where someone with no team may start one */
  onCreateTeam?: () => void;
  /** set once My Cloud's files are ready to open */
  onFiles?: () => void;
  onPublishedApps?: () => void;
  onSkillBurgers?: () => void;
  /** set only on a Team Cloud: its shared folder */
  onTeamFiles?: () => void;
  archived?: ArchivedBots;
}): SidebarMenuItem[] {
  return [
    ...(onAutomations ? [{ key: "automations", label: t("sidebar.nav.automations"), icon: <Zap size={16} />, active: activeView === "routines", attention: automationsNeedYou, onSelect: onAutomations }] : []),
    ...(onTeamMap ? [{ key: "team-map", label: t("sidebar.nav.teamMap"), icon: <UsersRound size={16} />, active: activeView === "team-map", onSelect: onTeamMap }] : []),
    ...(onCreateTeam ? [{ key: "create-team", label: t("sidebar.menu.createTeam"), icon: <UserPlus size={16} />, onSelect: onCreateTeam }] : []),
    ...(onFiles ? [{ key: "files", label: t("sidebar.nav.files"), icon: <FolderOpen size={16} />, active: activeView === "files", onSelect: onFiles }] : []),
    ...(onPublishedApps ? [{ key: "published-apps", label: t("sidebar.nav.publishedApps"), icon: <Rocket size={16} />, active: activeView === "published-apps", onSelect: onPublishedApps }] : []),
    ...(onSkillBurgers ? [{ key: "skill-burgers", label: t("skillBurger.list.title"), icon: <Hamburger size={16} />, active: activeView === "skill-burgers", onSelect: onSkillBurgers }] : []),
    ...(onTeamFiles ? [{ key: "team-files", label: t("sidebar.nav.teamFiles"), icon: <FolderTree size={16} />, active: activeView === "team-files", onSelect: onTeamFiles }] : []),
    ...(archived?.count ? [{ key: "archived", label: t("sidebar.archived.title"), icon: <Archive size={16} />, value: String(archived.count), onSelect: archived.open }] : []),
  ];
}

/** The account button's name: the person, then whatever its dot is raised for, then the move to My Cloud while it goes. */
export function accountLabel(name: string, { update, move = null, announcements = false }: {
  update: string | null; move?: AccountMoveKind | null; announcements?: boolean;
}): string {
  const needsYou = move === "failed" ? t("sidebar.account.moveNeedsYou") : "";
  return [name, needsYou, move === "sending" ? t("sidebar.account.moving") : "", update ?? "", announcements ? t("announcements.new") : ""].filter(Boolean).join(" · ");
}

export type AccountDot = "danger" | "accent";
const DOT_COLOR: Record<AccountDot, string> = { danger: "bg-danger", accent: "bg-accent" };

/** The avatar's dot: red while a failed update or the failing move to My Cloud need the person, or while an
 * announcement is new to them; the accent for an update; none for the move on its way or done (what it brought waits in
 * the menu). */
export function accountDot({ update, move, announcements = false }: {
  update: "failed" | "news" | null; move: AccountMoveKind | null; announcements?: boolean;
}): AccountDot | null {
  if (update === "failed" || move === "failed" || announcements) return "danger";
  return update ? "accent" : null;
}

/** `besideRail`: the window's rail of places stands beside the page and switches places, so Switch to… isn't offered twice. */
export function placeMenuItems(place: Pick<WorkspacePlace, "bridge" | "current" | "cloudHome" | "onLine" | "openMenu" | "switchable">, { owner, name, onCloudSettings, besideRail = false }: {
  owner: string | null;
  /** A team's name on a team's Cloud. */
  name?: string;
  onCloudSettings: () => void;
  besideRail?: boolean;
}): SidebarMenuItem[] {
  const here = <Check size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />;
  if (!place.switchable) {
    if (!place.cloudHome && !place.current?.home) return [];
    const subtitle = [place.onLine, owner ? t("sidebar.cloudOwner", { email: owner }) : ""].filter(Boolean).join(" · ");
    return [{ key: "place", label: name || t("cloudSetup.myCloud"), ...(subtitle ? { subtitle } : {}), icon: <Cloud size={16} />, trailing: here, onSelect: onCloudSettings }];
  }
  const current = place.current;
  const icon = cloudColor(current?.color) ? <CloudTile color={current?.color} size={16} />
    : current?.local === false || (place.cloudHome && !current) ? <Cloud size={16} /> : <Laptop size={16} />;
  return [
    ...(current ? [{ key: "place", label: current.name, ...(place.cloudHome && place.onLine ? { subtitle: place.onLine } : {}), icon, trailing: here, onSelect: place.openMenu }] : []),
    ...(besideRail ? [] : [{ key: "switch-place", label: t("sidebar.menu.switchTo"), icon: <ArrowLeftRight size={16} />, onSelect: place.openMenu }]),
  ];
}

type PlanWindowUse = { available: boolean; usedPercent: number | null; resetsAt: string | null };
export type PlanUsageWindows = { providers: Array<{ ok: boolean; plan: string | null; weekly: PlanWindowUse; fiveHour: PlanWindowUse; extra?: Array<{ label: string; usedPercent: number }> }> };

export interface UsageSummary {
  value: string;
  weekly?: boolean;
  resets?: string;
}

export function resetsIn(at: number | null, now: number): string | undefined {
  if (at === null || !Number.isFinite(at) || at <= now) return undefined;
  const hours = (at - now) / 3_600_000;
  const format = new Intl.RelativeTimeFormat(activeLocale(), { numeric: "auto" });
  return t("sidebar.menu.resets", { when: hours < 24 ? format.format(Math.max(1, Math.round(hours)), "hour") : format.format(Math.round(hours / 24), "day") });
}

export function planUsageSummary(report: PlanUsageWindows | null, now = Date.now()): UsageSummary | null {
  const signedIn = report?.providers.filter((provider) => provider.ok) ?? [];
  for (const window of ["weekly", "fiveHour"] as const) {
    const known = signedIn.map((provider) => provider[window]).filter((entry) => entry.available && entry.usedPercent !== null);
    if (known.length === 0) continue;
    const tightest = known.reduce((most, entry) => (entry.usedPercent! > most.usedPercent! ? entry : most));
    const resets = resetsIn(tightest.resetsAt ? Date.parse(tightest.resetsAt) : null, now);
    return { value: t("sidebar.menu.usageUsed", { percent: Math.round(tightest.usedPercent!) }), weekly: window === "weekly", ...(resets ? { resets } : {}) };
  }
  const budgets = signedIn.flatMap((provider) => provider.extra?.filter((extra) => extra.label === "Monthly spend") ?? []);
  return budgets.length ? { value: t("sidebar.menu.usageUsed", { percent: Math.round(Math.max(...budgets.map((budget) => budget.usedPercent))) }) } : null;
}

export function cloudUsageSummary(plan: CloudPlanSnapshot | null): UsageSummary | null {
  if (plan?.status !== "paid") return null;
  const usage = plan.usage;
  if (usage?.meters.length) return { value: t("sidebar.menu.usageUsed", { percent: Math.max(...usage.meters.map(meterPercent)) }), resets: resetLine(usage) };
  return null;
}

/** A key hint at a menu row's end: plain 12/16 tertiary text, the same for every row. */
function keyHint(label: string | null | undefined): React.ReactNode {
  return label ? <span aria-hidden="true" className="shrink-0 text-[12px] leading-4 text-ink-tertiary">{label}</span> : undefined;
}

/** ⌘, opens Settings from the app's own menu; a browser has no such key. */
function settingsKeyHint(): React.ReactNode {
  const platform = typeof window === "undefined" ? undefined : window.ogb?.platform;
  if (!platform) return undefined;
  return keyHint(platform === "darwin" ? "⌘," : "Ctrl+,");
}

const ROLE_WORDS: Record<string, LocaleKey> = { owner: "sidebar.menu.role.owner", admin: "sidebar.menu.role.admin", member: "sidebar.menu.role.member" };

export interface AccountHeader {
  name: string;
  line: string;
  avatar: React.ReactNode;
  onOpen: () => void;
}

export interface HelpActions {
  onShortcuts: () => void;
  onAbout: () => void;
  onHelp: () => void;
  onFeedback: () => void;
  onWhatsNew?: () => void;
}

/** Help's rows, in the account menu's Help submenu on a phone and behind the sidebar's Help button elsewhere. */
export function helpMenuItems({ update, onShortcuts, onAbout, onHelp, onFeedback, onWhatsNew }: HelpActions & { update: SidebarMenuItem | null }): SidebarMenuItem[] {
  return [
    { key: "help", label: t("sidebar.menu.help"), icon: <HelpCircle size={16} />, onSelect: onHelp },
    ...(onWhatsNew ? [{ key: "whats-new", label: t("sidebar.menu.whatsNew"), icon: <Sparkles size={16} />, onSelect: onWhatsNew }] : []),
    { key: "shortcuts", label: t("sidebar.menu.shortcuts"), icon: <Keyboard size={16} />, trailing: keyHint(shortcutLabel("shortcuts-cheat-sheet")), onSelect: onShortcuts },
    { key: "feedback", label: t("sidebar.menu.feedback"), icon: <MessageSquare size={16} />, onSelect: onFeedback },
    ...(update ? [{ ...update, separatorBefore: true }] : []),
    { key: "about", label: t("sidebar.menu.aboutApp", { app: productName() }), icon: <Info size={16} />, separatorBefore: !update, onSelect: onAbout },
  ];
}

/** One menu for Simple, Advanced and phone width: your account, Devices and Settings, Simple's own places to go,
 * then Plan & billing and Help, with any other accounts and Sign out last. A ready update is raised to the top. */
export function profileMenuItems({
  phone,
  connectPhone = null,
  update,
  updateTop = null,
  move = [],
  header,
  invite = null,
  plan = null,
  switchPlace = null,
  accounts = [],
  simple,
  onSettings,
  onShortcuts,
  onAbout,
  onHelp,
  onFeedback,
  onWhatsNew,
  announcements = null,
  signOut = null,
  signOutElsewhere = null,
  sidebarShortcuts = false,
}: {
  phone: SidebarMenuItem | null;
  /** Connect your phone, right under Devices */
  connectPhone?: SidebarMenuItem | null;
  update: SidebarMenuItem | null;
  updateTop?: { label: string; action: string } | null;
  /** the move to My Cloud's own rows, first of all (AccountMove) */
  move?: SidebarMenuItem[];
  header: AccountHeader;
  /** a team's Invite people, for its Owner and Admins: under the header */
  invite?: (() => void) | null;
  plan?: SidebarMenuItem | null;
  /** only when the rail is hidden and there is another place to go to */
  switchPlace?: SidebarMenuItem | null;
  /** who is signed in on this device, and Sign out: the last rows */
  accounts?: SidebarMenuItem[];
  simple?: { tools: SidebarMenuItem[] };
  onSettings: () => void;
  onShortcuts: () => void;
  onAbout: () => void;
  onHelp: () => void;
  onFeedback: () => void;
  onWhatsNew?: () => void;
  /** Announcements, with its red dot while one is new to the person */
  announcements?: { unread: boolean; onSelect: () => void; active: boolean } | null;
  /** the last row while someone is signed in, where signing out can work from this page */
  signOut?: (() => void) | null;
  /** a Cloud's page in the desktop window: Sign out happens on This computer, and this row goes there */
  signOutElsewhere?: { place: string; open: () => void } | null;
  /** Plan & billing, Announcements and Help are at the window rail's foot (RailFoot), so the menu leaves them out */
  sidebarShortcuts?: boolean;
}): SidebarMenuItem[] {
  const raised: SidebarMenuItem | null = update && updateTop ? {
    ...update,
    label: updateTop.label,
    subtitle: undefined,
    attention: false,
    trailing: <span className="ui-button ui-button-sm ui-button-primary pointer-events-none flex h-6 shrink-0 items-center rounded-full px-2.5 text-[12px] font-medium">{updateTop.action}</span>,
  } : null;
  const help = helpMenuItems({ update: raised ? null : update, onShortcuts, onAbout, onHelp, onFeedback, onWhatsNew });
  const account: SidebarMenuItem = { key: "account", label: header.name, subtitle: header.line, icon: header.avatar, large: true, chevron: true, onSelect: header.onOpen };
  const inviting: SidebarMenuItem | null = invite ? { key: "invite", label: t("sidebar.invitePeople"), icon: <UserPlus size={16} />,
    trailing: <ArrowUpRight size={12} aria-hidden="true" className="text-ink-tertiary" />, onSelect: invite } : null;
  const settings: SidebarMenuItem = { key: "settings", label: t("sidebar.menu.settings"), icon: <SettingsIcon size={16} />, trailing: settingsKeyHint(), onSelect: onSettings };
  const support: SidebarMenuItem | null = sidebarShortcuts ? null : { key: "support", label: t("sidebar.menu.helpShort"), icon: <LifeBuoy size={16} />, submenu: help, onSelect: () => {} };
  const news: SidebarMenuItem | null = announcements && !sidebarShortcuts ? { key: "announcements", label: t("announcements.title"), icon: <Megaphone size={16} />, active: announcements.active,
    attention: announcements.unread, onSelect: announcements.onSelect } : null;
  if (sidebarShortcuts) plan = null;
  const present = (...items: Array<SidebarMenuItem | null | false>) => items.filter((item): item is SidebarMenuItem => Boolean(item));
  const out: SidebarMenuItem[] = [...accounts.filter((item) => item.key !== "accounts-sign-out"),
    ...(signOut ? [{ key: "sign-out", label: t("accounts.signOut"), icon: <LogOut size={16} />, onSelect: signOut }]
      // The full words, as on Your account; a sentence this long wraps rather than being cut short.
      : signOutElsewhere ? [{ key: "sign-out", label: t("settings.account.fromHere", { place: signOutElsewhere.place }), wrap: true, icon: <LogOut size={16} />,
        trailing: <ArrowUpRight size={12} aria-hidden="true" className="text-ink-tertiary" />, onSelect: signOutElsewhere.open }]
      : accounts.filter((item) => item.key === "accounts-sign-out"))];
  // Plan & billing follows Settings (Simple's own places sit between them); both modes end with Help, then Sign out.
  const groups = simple
    ? [move, present(raised), present(account, inviting), present(phone, connectPhone, settings), simple.tools, present(plan, switchPlace), present(news, support), out]
    : [move, present(raised), present(account, inviting), present(phone, connectPhone, settings, plan), present(switchPlace, news, support), out];
  return groups.filter((group) => group.length > 0)
    .flatMap((group, at) => group.map((item, index) => (at > 0 && index === 0 ? { ...item, separatorBefore: true } : item)));
}

export interface ArchivedBots {
  count: number;
  open: () => void;
}

export interface SimpleAccount {
  place: WorkspacePlace;
  owner: string | null;
  automationsNeedYou: boolean;
  archived?: ArchivedBots;
}

export function useSimpleAccount(place: WorkspacePlace, owner: string | null, archived?: ArchivedBots): SimpleAccount {
  return { place, owner, automationsNeedYou: useAutomationsNeedYou(), archived };
}

export function useSessionState(): SessionState | null {
  const [session, setSession] = useState<SessionState | null>(null);
  useEffect(() => {
    let active = true;
    void readSessionState().then((state) => {
      if (active) setSession(state);
    });
    return () => { active = false; };
  }, []);
  return session;
}

/** The update row: this app's updater, else (a Cloud's page in the desktop window, which can't update the app) where that
 * happens, else the server's own check. */
export function useUpdateEntry(cloudHome: boolean): UpdateEntry | null {
  const desktopUpdate = useUpdateItem();
  const serverUpdate = useServerUpdateItem(!window.ogb?.updater);
  const openComputer = window.ogb?.rail?.openComputer;
  const elsewhere = !desktopUpdate && !pageIsThisComputer() && Boolean(window.ogb) && cloudHome && openComputer;
  if (desktopUpdate) return desktopUpdate;
  if (elsewhere) {
    const label = t("settings.updates.checkFrom", { place: t("rail.thisComputer") });
    return { phase: "idle", pending: false, label,
      item: { key: "update", label, wrap: true, icon: <RefreshCw size={16} />, trailing: <ArrowUpRight size={12} aria-hidden="true" className="text-ink-tertiary" />, onSelect: () => void openComputer("app").catch(() => {}) } };
  }
  return serverUpdate;
}

/** `refocus` puts focus back on the button that opened the menu before the shortcuts sheet opens over it. */
export function useHelpActions(refocus: () => void): { actions: HelpActions; dialog: React.ReactNode } {
  const dispatch = useStoreDispatch();
  const [aboutOpen, setAboutOpen] = useState(false);
  return {
    actions: {
      onShortcuts: () => {
        refocus();
        dispatch({ type: "toggleShortcuts", open: true });
      },
      onAbout: () => setAboutOpen(true),
      onHelp: () => void openExternalLink(HELP_CENTER_URL),
      onFeedback: () => void openExternalLink(FEEDBACK_URL),
      onWhatsNew: () => void openExternalLink(RELEASES_URL),
    },
    dialog: aboutOpen ? <AboutDialog open onClose={() => setAboutOpen(false)} /> : null,
  };
}

export interface PlanEntry {
  /** "Pro · 8% used this week", "Free · Add a Cloud" or the plan's name; none in a browser */
  line?: string;
  /** the paid Cloud plan's tightest meter, for the sidebar button's dial */
  percent: number | null;
  open: () => void;
}

/** Plan & billing, where this window can show it: the desktop app with a Cloud account or plan, or a Cloud's owner in a browser. */
export function usePlanEntry(session: SessionState | null): PlanEntry | null {
  const { cloudHome, hasTeam } = useStoreSelector((state) => ({ cloudHome: state.config?.cloudHome === true, hasTeam: Boolean(state.config?.team) }), sameFields);
  const dispatch = useStoreDispatch();
  const remote = window.ogb?.remoteClient?.active === true;
  const desktop = Boolean(window.ogb);
  const snapshot = useCloudPlanSnapshot(usageBridge(cloudHome) ?? (remote ? undefined : window.ogb?.cloudPlan));
  const summary = useAccountSummary();
  const here = !remote && (desktop ? Boolean(window.ogb?.cloudAccount || (window.ogb?.cloudPlan && cloudHome))
    : cloudHome && !hasTeam && isOwnerOrAdmin(session));
  if (!here) return null;
  const percent = snapshot?.status === "paid" && snapshot.usage?.meters.length ? includedUsePercent(snapshot.usage) : null;
  const line = !desktop ? undefined : percent !== null ? t("sidebar.menu.plan.used", { plan: summary.plan ?? cloudPlanLabel(snapshot?.tier), percent })
    : summary.signedIn === false || summary.plan === t("settings.account.free") ? t("sidebar.menu.plan.free") : summary.plan ?? undefined;
  return { ...(line ? { line } : {}), percent, open: () => dispatch({ type: "toggleAppSettings", open: true, section: "plan" }) };
}

/** Whether the window rail's foot holds Plan & billing, Announcements and Help, so the account menu leaves them out. Not
 * without a rail (a browser, or one the person hid), not on a phone's avatar (`circle`), and not on an app too old for
 * the foot, beside which a newer Cloud's page keeps them. */
export function railFootBeside(besideRail: boolean, circle: boolean): boolean {
  return besideRail && !circle && typeof window.ogb?.rail?.onAct === "function";
}

/** `circle` is the phone's round avatar button at the top of the bot list. */
export function SidebarProfileMenu({ iconOnly = false, rail = false, circle = false, simple: account }: {
  iconOnly?: boolean; rail?: boolean; circle?: boolean; simple?: SimpleAccount;
} = {}) {
  const { cloudHome, configProfile, teamName, activeView } = useStoreSelector((state) => ({ cloudHome: state.config?.cloudHome === true, configProfile: state.config?.profile, teamName: state.config?.team?.name ?? null, activeView: state.activeView }), sameFields);
  const hasTeam = teamName !== null;
  const dispatch = useStoreDispatch();
  const simple = account !== undefined;
  const [menuOpen, setMenuOpen] = useState(false);
  const advancedMode = useAdvancedMode(), skillBurger = useFeature("skillBurger"), promotions = useFeature("promotions");
  const teamRole = useTeamPeople()?.me?.role, invite = useTeamInviteLink();
  const automationsNeedYou = useAutomationsNeedYou();
  const phoneState = usePhonePlaceState(menuOpen);
  const place = useSettingsPlace();
  const summary = useAccountSummary();
  const update = useUpdateEntry(cloudHome);
  const here = pageIsThisComputer();
  const openComputer = window.ogb?.rail?.openComputer;
  const [signingOut, setSigningOut] = useState<"desktop" | "browser" | null>(null);
  const session = useSessionState();
  const triggerRef = useRef<HTMLSpanElement>(null);
  const help = useHelpActions(() => triggerRef.current?.closest("button")?.focus());
  const plan = usePlanEntry(session);

  const profile = profileForSession(configProfile, session);
  const name = profileLabel(profile);
  const remote = window.ogb?.remoteClient?.active === true;
  const besideRail = railShown(usePlaces());
  const sidebarShortcuts = railFootBeside(besideRail, circle);
  const places = simpleMenuPlaces({ quietBar: simple, filesReady: useCloudFilesReady() });
  const desktop = Boolean(window.ogb);
  const openSettings = (section: AppSettingsSection) => dispatch({ type: "toggleAppSettings", open: true, section });
  const move = useAccountMove(cloudHome, { onOpen: () => openSettings("plan"), onPairPhone: () => dispatch(phonePairingSettingsAction()) });
  const accounts = useAccounts();
  const news = useAnnouncements();
  const openSource = desktop && !window.ogb?.cloudAccount && !window.ogb?.cloudPlan;
  const createTeam = createTeamAction({ team: hasTeam, account: news.account, canAddCloud: news.cloudBridge, branded: news.branded, organization: news.organization, promotions, remote });

  const items = profileMenuItems({
    phone: remote ? null : phoneDevicesItem(phoneState, place.name, () => openSettings("phone")),
    connectPhone: remote ? null : connectPhoneItem(phoneState, () => dispatch(phonePairNowAction())),
    update: update?.item ?? null,
    updateTop: simpleUpdateTop(update),
    move: move.items,
    header: teamName !== null ? {
      name: teamName,
      line: [teamRole && ROLE_WORDS[teamRole] ? t(ROLE_WORDS[teamRole]) : "", name].filter(Boolean).join(" · "),
      avatar: <span aria-hidden="true" data-account-team="" className="grid size-8 shrink-0 place-items-center rounded-lg bg-ink/[0.08] text-[13px] font-semibold text-ink-secondary">{profileInitials({ name: teamName })}</span>,
      onOpen: () => openSettings("overview"),
    } : {
      name,
      // A browser's line would name the server's address; Settings → Your account keeps it.
      line: !desktop && place.kind === "server" ? profile?.email?.trim() ?? ""
        : accountLine({ ...summary, email: summary.email ?? (summary.plan ? profile?.email ?? null : null) }, { browser: !desktop, place: place.name, openSource }),
      avatar: <InitialsAvatar initials={profileInitials(profile)} avatarUrl={profile?.avatarUrl} size={32} fontSize={13} className="bg-ink/[0.08]" />,
      onOpen: () => openSettings("account"),
    },
    invite: invite ? () => void openExternalLink(invite) : null,
    plan: plan ? { key: "plan", label: t("settings.page.plan"), ...(plan.line ? { subtitle: plan.line } : {}), icon: <CreditCard size={16} />, onSelect: plan.open } : null,
    switchPlace: !besideRail && desktop && !remote && window.ogb?.workspaces && account?.place.switchable
      ? { key: "switch-place", label: t("sidebar.menu.switchPlace"), icon: <ArrowLeftRight size={16} />, chevron: true, onSelect: account.place.openMenu } : null,
    accounts: accountMenuItems(accounts),
    // Simple's own places to go, at every width: the phone's round avatar has them too.
    ...(account || (circle && !advancedMode) ? { simple: {
      tools: toolMenuItems({
        activeView: activeView,
        automationsNeedYou,
        onAutomations: places.automations ? () => dispatch({ type: "showRoutines", view: "list" }) : undefined,
        // Every place has its bots and departments to see on the map, with or without a team.
        onTeamMap: () => dispatch({ type: "showTeamMap" }),
        onCreateTeam: createTeam ? () => createTeam.inApp ? dispatch({ type: "openCloudAdd", source: WHATS_NEW_SOURCES.team }) : void openExternalLink(createTeam.url) : undefined,
        onFiles: places.files ? () => dispatch({ type: "showFiles" }) : undefined,
        onPublishedApps: places.publishedApps ? () => dispatch({ type: "showPublishedApps" }) : undefined,
        onSkillBurgers: skillBurger ? () => dispatch({ type: "showSkillBurgers" }) : undefined,
        onTeamFiles: hasTeam ? () => dispatch({ type: "showTeamFiles" }) : undefined,
        archived: account?.archived,
      }),
    } } : {}),
    onSettings: () => openSettings("overview"),
    ...help.actions,
    announcements: { unread: news.unread, active: activeView === "announcements", onSelect: () => dispatch({ type: "showAnnouncements" }) },
    // Every Sign out asks first: "Sign out of MausBot?" and what keeps running.
    signOut: accounts.view?.active ? null
      : !desktop && session?.kind === "session" ? () => setSigningOut("browser")
      : desktop && !remote && window.ogb?.cloudAccount && summary.signedIn ? () => setSigningOut("desktop")
      : null,
    signOutElsewhere: desktop && !remote && !here && !window.ogb?.cloudAccount && summary.signedIn && openComputer
      ? { place: t("rail.thisComputer"), open: () => void openComputer("account").catch(() => {}) } : null,
    sidebarShortcuts,
  });
  // The rail's Announcements button wears its own dot.
  const newsDot = news.unread && !sidebarShortcuts;
  const noteworthy = update && updateNoteworthy(update.phase, update.pending) && !updateHasButton(update.phase);
  const initials = profileInitials(profile);
  const nameless = simple && initials === "?" ? <UserRound size={16} aria-hidden /> : undefined;
  const label = accountLabel(name, { update: simple && noteworthy && update ? update.label : null, move: move.kind, announcements: newsDot });
  const dot = accountDot({ update: noteworthy ? (update.phase === "error" ? "failed" : "news") : null, move: move.kind, announcements: newsDot });
  // Advanced's full row has its own update badge: its avatar's dot is the move's and the announcements' alone.
  const moveDot = accountDot({ update: null, move: move.kind, announcements: newsDot });

  return (
    <>
      <SidebarPopoverMenu
        width={272}
        items={items}
        ariaLabel={name}
        onOpenChange={setMenuOpen}
        triggerClassName={iconOnly || simple ? cn("shrink-0", circle || simple ? "rounded-full" : "rounded-xl") : "w-full"}
        triggerTitle={iconOnly || simple ? label : undefined}
        triggerLabel={label}
        triggerTour={account?.place.switchable ? "server-switcher" : undefined}
        renderTrigger={({ open }) => simple ? (
          <span
            ref={triggerRef}
            data-sidebar-account=""
            className={cn("relative flex size-9 items-center justify-center rounded-full ring-2 transition-shadow", open ? "ring-ink/15" : "ring-transparent hover:ring-ink/10")}
          >
            <InitialsAvatar initials={initials} avatarUrl={profile?.avatarUrl} size={36} fallback={nameless} fontSize={14} className="ring-1 ring-inset ring-ink/[0.04]" />
            {dot && <span aria-hidden data-account-dot={dot} className={cn("absolute -right-0.5 -top-0.5 size-2.5 rounded-full ring-2 ring-panel", DOT_COLOR[dot])} />}
          </span>
        ) : iconOnly ? (
          <span
            ref={triggerRef}
            className={cn(
              "relative flex items-center justify-center rounded-xl transition-colors",
              rail ? "size-10" : "size-[46px]",
              circle && "size-10 rounded-full border border-hairline bg-card",
              open ? "bg-raised" : "hover:bg-raised/50",
            )}
          >
            <InitialsAvatar initials={initials} avatarUrl={profile?.avatarUrl} size={rail ? 30 : circle ? 26 : 28} />
            {dot && <span aria-hidden data-account-dot={dot} className={cn("absolute end-1 top-1 size-2.5 rounded-full ring-2 ring-app", DOT_COLOR[dot])} />}
          </span>
        ) : (
          <span
            ref={triggerRef}
            className={cn(
              "flex min-h-[46px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors",
              open ? "bg-raised" : "hover:bg-raised/50",
            )}
          >
            <span className="relative flex shrink-0">
              <InitialsAvatar initials={profileInitials(profile)} avatarUrl={profile?.avatarUrl} size={28} />
              {moveDot && <span aria-hidden data-account-dot={moveDot} className={cn("absolute -right-0.5 -top-0.5 size-2 rounded-full ring-2 ring-app", DOT_COLOR[moveDot])} />}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[14px] font-medium leading-5 text-ink">{name}</span>
              <AccountMoveStatus kind={move.kind} place={move.place} />
            </span>
            {noteworthy && (
              <span
                title={update.label}
                aria-label={update.label}
                className={cn(
                  "flex size-6 shrink-0 items-center justify-center rounded-full",
                  update.phase === "error" ? "bg-danger/15 text-danger" : "bg-accent/15 text-accent",
                )}
              >
                <UpdateIcon phase={update.phase} pending={update.pending} size={14} />
              </span>
            )}
          </span>
        )}
      />
      {help.dialog}
      {signingOut && <SignOutConfirm browser={signingOut === "browser"} here={signingOut === "browser" ? place.name : t("rail.thisComputer")}
        cloud={signingOut === "desktop" && summary.plan ? t("cloudSetup.myCloud") : null} onClose={() => setSigningOut(null)}
        onConfirm={() => signingOut === "browser"
          ? api("/api/auth/logout", { method: "POST" }).finally(() => location.reload())
          : window.ogb?.cloudAccount?.signOut()} />}
      {accounts.sheet && <AccountsSheet adding={accounts.sheet.email} note={accounts.sheet.note} onClose={accounts.closeSheet} />}
    </>
  );
}
