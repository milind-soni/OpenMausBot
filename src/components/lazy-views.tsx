import { lazyScreen } from "./lazy-screens";

// Mode-specific, onboarding, and preview views kept out of the initial App chunk and loaded on demand when shown.
export const GroupView = lazyScreen("GroupView", async () => (await import("./GroupView")).GroupView);
export const RoomFeedView = lazyScreen("RoomFeedView", async () => (await import("./room-feed/RoomFeedView")).RoomFeedView);
export const ForkPanel = lazyScreen("ForkPanel", async () => (await import("./ForkPanel")).ForkPanel);
export const WebPanelPage = lazyScreen("WebPanelPage", async () => (await import("./WebPanelPage")).WebPanelPage);
export const TeamWelcome = lazyScreen("TeamWelcome", async () => (await import("./TeamWelcome")).TeamWelcome);
export const CloudWelcome = lazyScreen("CloudWelcome", async () => (await import("./cloud-welcome/CloudWelcome")).CloudWelcome);
export const CloudIntent = lazyScreen("CloudIntent", async () => (await import("./CloudIntent")).CloudIntent);
export const CloudEngineSignIn = lazyScreen("CloudEngineSignIn", async () => (await import("./CloudEngineSignIn")).CloudEngineSignIn);
export const NoEngines = lazyScreen("NoEngines", async () => (await import("./NoEngines")).NoEngines);
export const MemberApps = lazyScreen("MemberApps", async () => (await import("./MemberApps")).MemberApps);
export const SkillBurgerSlot = lazyScreen("SkillBurgerSlot", async () => (await import("./skill-burger/SkillBurgerSlot")).SkillBurgerSlot);
export const SiteFrame = lazyScreen("SiteFrame", async () => (await import("./published-apps/SiteFrame")).SiteFrame);
// Drawn only once someone opens them: a call with a room, a sidebar search, a new room, About and Sign out.
export const GroupCall = lazyScreen("GroupCall", async () => (await import("./GroupCallBody")).default);
export const SearchResults = lazyScreen("SearchResults", async () => (await import("./SearchResults")).SearchResults);
export const NewRoomPanel = lazyScreen("NewRoomPanel", async () => (await import("./SidebarNewRoomPanel")).NewRoomPanel);
export const AboutDialog = lazyScreen("AboutDialog", async () => (await import("./AboutDialog")).AboutDialog);
// A team's own layout: its pages and its sheets.
export const AppsPage = lazyScreen("AppsPage", async () => (await import("./team/AppsPage")).AppsPage);
export const TeamPage = lazyScreen("TeamPage", async () => (await import("./team/TeamPage")).TeamPage);
export const WorkPanel = lazyScreen("WorkPanel", async () => (await import("./team/WorkPanel")).WorkPanel);
export const ShareSheet = lazyScreen("ShareSheet", async () => (await import("./team/ShareSheet")).ShareSheet);
export const ShareConversationSheet = lazyScreen("ShareConversationSheet", async () => (await import("./team/ShareConversationSheet")).ShareConversationSheet);
export const CreateBotDialog = lazyScreen("CreateBotDialog", async () => (await import("./team/CreateBotDialog")).CreateBotDialog);
export const CreateGroupDialog = lazyScreen("CreateGroupDialog", async () => (await import("./team/CreateGroupDialog")).CreateGroupDialog);
export const SignOutConfirm = lazyScreen("SignOutConfirm", async () => (await import("./settings/SignOutConfirm")).SignOutConfirm);
export const WaitingCards = lazyScreen("WaitingCards", async () => (await import("./inbox/WaitingCards")).WaitingCards);
export const TeamDirect = lazyScreen("TeamDirect", async () => (await import("./team/TeamDirect")).TeamDirect);
export const ConnectHere = lazyScreen("ConnectHere", async () => (await import("./team/ConnectHere")).ConnectHere);

const AFTER_LAUNCH_MS = 2_000;

/** What a team's first screen shows is fetched beside its data; what a tap from there shows, once launch is over. */
export function preloadTeamViews(): () => void {
  void WaitingCards.preload().catch(() => {});
  const later = setTimeout(() => { for (const view of [TeamDirect, ConnectHere]) void view.preload().catch(() => {}); }, AFTER_LAUNCH_MS);
  return () => clearTimeout(later);
}
