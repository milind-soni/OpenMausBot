export declare const CHROME_RAIL_WIDTH: number;
export declare const CHROME_RAIL_PATH: string;
export declare const RAIL_OFFER_GRACE_MS: number;
export declare const TABS_LOADING_GRACES: number;
export declare const TABS_ROOM_CSS: string;
export declare const TABS_ROOM_MAX_HEIGHT: number;
/** Where the places sit as tabs in the top bar of the page beside the rail: from its left, how wide and how tall. The page
 * says it in its own pixels; the rail's page hears it in the window's points. */
export interface TabsRoom { x: number; width: number; height: number }
/** A room a page asked for, in the window's points at its zoom, if it is a thin strip along the window's top. */
export declare function readTabsRoom(value: unknown, zoom?: number): TabsRoom | null;
export declare const TABS_ROOM_MIN_WIDTH: number;
/** Whether a page's room for the tabs is squeezed to nothing: its bar before it heard there are several places. */
export declare function collapsedTabsRoom(value: unknown, zoom?: number): boolean;
export type RailAction = "team-map" | "plan" | "announcements" | "shortcuts" | "about" | "usage" | "storage";
export declare const RAIL_ACTIONS: readonly RailAction[];
/** What the page beside the window's rail knows of it: whether this window has one and whether the person hid it. Never
 * the places on it. */
export interface ChromeRailState { available: boolean; hidden: boolean }
/** How the page beside the window's rail looks: the skin it wears and the custom properties its theme painted on its
 * root (`--color-ink`, `--font-sans`…), none when it wears no theme. */
export interface RailLook { skin: string; paint: Record<string, string> }
/** A look a page sent, if it is one: a skin this app knows and only a theme's own properties, each a plain value. */
export declare function readLook(value: unknown): RailLook | null;
/** `window.ogb.rail`. The page beside the rail offers the button that hides and shows it: `state()` from a document is
 * that offer, and main hides the rail only beside a document that made it. `drawsFrame()` from a document says it draws
 * the window's frame, so main puts the traffic lights in its top bar; `drawsFrame(false)`, that it draws none (the
 * person turned the frame off), so they go back at once. `expand`, `onLook`, `onSkin` and `onFramed` are the rail's
 * own page's, on this app's pages only. Each is absent on an older app. */
export interface ChromeRailBridge {
  state?(): Promise<ChromeRailState>;
  /** `height`: the top bar's, for the traffic lights; an older page's 28px bar when not said. */
  drawsFrame?(drawn?: boolean, height?: number): Promise<void>;
  /** The page beside the rail: the room it leaves in its top bar for the places' tabs, measured again as it moves; null
   * while it leaves none (no frame drawn), and the rail stands at the window's left edge. */
  tabs?(room: TabsRoom | null): Promise<void>;
  /** The rail's own page: where it sits as tabs in the top bar of the page beside it; null at the window's left edge. */
  onTabs?(callback: (room: TabsRoom | null) => void): () => void;
  /** From the person's click. */
  setHidden?(hidden: boolean): Promise<ChromeRailState>;
  onState?(callback: (state: ChromeRailState) => void): () => void;
  expand?(on: boolean): Promise<void>;
  /** The page beside the rail, each time its look changes. */
  showLook?(look: RailLook): void;
  /** The rail's own page: the look of the page beside it, to wear in place of its own. */
  onLook?(callback: (look: RailLook) => void): () => void;
  /** Older name: the skin of that look alone. */
  onSkin?(callback: (skin: string) => void): () => void;
  /** From the person's click on a page beside the rail: This computer opens, with Settings on that page when one is named. */
  openComputer?(page?: string): Promise<void>;
  /** Whether the page beside the rail draws the window's frame, as main hears it. */
  onFramed?(callback: (framed: boolean) => void): () => void;
  /** The rail's own page, from the person's click on its foot: the page beside it opens that. */
  act?(action: RailAction): Promise<void>;
  /** The page beside the rail: what the rail's foot asked it to open. */
  onAct?(callback: (action: RailAction) => void): () => void;
  /** The page beside the rail: whether it has announcements new to the person, for the rail's dot. */
  setUnread?(unread: boolean): Promise<void>;
  /** The rail's own page: whether the page beside it has announcements new to the person; null while that page hasn't
   * said (it can't open what the foot asks for yet, or ever, on an older Cloud). */
  onUnread?(callback: (unread: boolean | null) => void): () => void;
}
export interface ChromeRail {
  recent(origin: string): boolean;
  accountChanged(id: string | null): void;
  pageSettled(): Promise<void> | undefined;
  attach(window: unknown): void;
  refresh(): void;
  holdOpen(on: boolean): void;
  expand(on: boolean): void;
  owns(event: unknown): boolean;
  shown(): boolean;
  framed(): boolean;
  expanded(): boolean;
  tabs(): TabsRoom | null;
  /** The skin of the page beside the rail, worn by the rail's page now and each time it loads, unless that page's
   * document told its whole look. */
  wearSkin(skin: string): void;
  send(channel: string, ...values: unknown[]): void;
  install(ipcMain: { handle(channel: string, handler: (...args: any[]) => unknown): void; on(channel: string, listener: (...args: any[]) => void): void }): void;
}
export declare function createChromeRail(deps: {
  createView: (options: object) => any;
  preload: string;
  args: () => string[];
  url: () => string;
  wanted: () => boolean;
  several?: () => boolean;
  prefs?: () => { railHidden(): boolean; setRailHidden(hidden: boolean): void; windowFrame?(): boolean } | null;
  changed?: () => void;
  log?: (line: string) => void;
}): ChromeRail;
