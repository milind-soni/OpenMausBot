/** The side panels open beside the chat, and which of them are 320px wide or less. */
export interface OpenSidePanels {
  /** Simple mode: the inbox is 320 wide and the bot panel 370; Advanced draws them wider. */
  simple: boolean;
  /** A team's layout: a room's panel and the inbox are as wide as Simple's bot panel. */
  team?: boolean;
  /** A remote client's bot panel is 400 wide. */
  remoteClient: boolean;
  /** The bot panel (Simple 370, Advanced up to 420). */
  bot: boolean;
  /** A room's panel, 320 in both modes. */
  room: boolean;
  /** The inbox: 320 in Simple, 380 in Advanced, wider still when widened. */
  inbox: boolean;
  inboxWide: boolean;
  /** Notifications, 300. */
  notifications: boolean;
  /** Computer (360 and up), Inspector (up to 460), Activity (400), Fork (360). */
  wide: boolean;
}

export function anySidePanel(panels: OpenSidePanels): boolean {
  return panels.bot || panels.room || panels.inbox || panels.notifications || panels.wide;
}

/** Whether every open side panel is 320px wide or less, so the open sidebar (280) and a chat of at least 440 fit beside
 * it from SIDEBAR_AND_NARROW_PANEL_FIT up. */
export function onlyNarrowSidePanels(panels: OpenSidePanels): boolean {
  if (panels.wide) return false;
  if (panels.bot) return false;
  if (panels.inbox && (!panels.simple || panels.inboxWide)) return false;
  return true;
}

/** The open panels that take their room from the chat: Simple's own bot panel (not a remote client's), and in a team's
 * layout the two others like it. Opening or closing one leaves the sidebar's width, and its pinned bots, as they were. */
function roomFromChat(panels: OpenSidePanels): Pick<OpenSidePanels, "bot" | "room" | "inbox"> {
  const own = panels.simple && !panels.remoteClient, team = own && panels.team === true;
  return { bot: own && panels.bot, room: team && panels.room, inbox: team && panels.inbox };
}

/** The open panels that make room for themselves out of the sidebar. */
export function panelsMovingSidebar(panels: OpenSidePanels): OpenSidePanels {
  const still = roomFromChat(panels);
  return { ...panels, bot: panels.bot && !still.bot, room: panels.room && !still.room, inbox: panels.inbox && !still.inbox };
}

/** Whether such a panel floats over the chat's edge instead of standing beside it: in a window too narrow for the open
 * sidebar, a chat of 320 and the panel (`fits`, SIDEBAR_AND_BOT_PANEL_FIT). */
export function sidePanelFloats(panels: OpenSidePanels, fits: boolean): boolean {
  const { bot, room, inbox } = roomFromChat(panels);
  return !fits && (bot || room || inbox);
}

/** Whether the sidebar folds to its column of avatars: only while a side panel that moves it is open and the window is
 * too narrow for the sidebar, a chat of at least 440 and that panel. */
export function sidebarFoldsForPanel(open: OpenSidePanels, fits: { wide: boolean; narrow: boolean }): boolean {
  const panels = panelsMovingSidebar(open);
  if (!anySidePanel(panels) || fits.wide) return false;
  return !(fits.narrow && onlyNarrowSidePanels(panels));
}
