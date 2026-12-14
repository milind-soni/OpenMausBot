export interface DesktopNotificationNote {
  title: string;
  body: string;
  tag?: string;
  silent?: boolean;
  /** The bot's picture, on the page's own origin. */
  picture?: string;
  botId: string;
  threadId: string;
  /** A low-risk approval the person may settle from the banner: on macOS the banner shows these two words as buttons,
   * and a tap comes back through `onAnswer`. Elsewhere it is ignored and the banner only opens the thread. */
  answer?: { threadId: string; requestId: string; allow: string; deny: string };
}

/** A tap on a banner's Allow or Deny. The page answers it as its card would, under the same checks. */
export interface DesktopNotificationAnswer {
  botId: string;
  threadId: string;
  requestId: string;
  behavior: "allow" | "deny";
}

/** What the system does with this app's notifications, as far as main can tell: `unasked` and `asking` only on macOS. */
export type SystemNotificationState = "on" | "blocked" | "unasked" | "asking" | "unsupported";

export interface DesktopNotificationStatus {
  state: SystemNotificationState;
  /** The system has a settings page for this app's notifications that `openSettings` can open. */
  settings: boolean;
}

export interface DesktopNotificationTest extends DesktopNotificationStatus {
  /** What the system did with the test banner; `unknown` when it said nothing in time. */
  tested: "shown" | "failed" | "unknown";
  /** The system's own words for a failure, to copy into a bug report. */
  detail?: string;
}

export interface DesktopNotificationsBridge {
  /** Resolves false when main shows nothing (no system support, or not this window's page): the page shows its own. */
  show(note: DesktopNotificationNote): Promise<boolean>;
  /** A click on one of them brought this page up: open that thread. */
  onOpen(cb: (target: { botId: string; threadId: string }) => void): () => void;
  /** A tap on a banner's Allow or Deny. Absent in an app older than this page. */
  onAnswer?(cb: (answer: DesktopNotificationAnswer) => void): () => void;
  /** That tap's answer did not land, or its request had already closed: main raises the window on its thread. False when
   * this page was not sent that tap. */
  unanswered?(requestId: string): Promise<boolean>;
  /** Absent in an app older than this page. Null when this page may not ask. */
  status?(): Promise<DesktopNotificationStatus | null>;
  /** Shows a banner now and reports what the system did with it; on macOS the first one is what makes macOS ask. */
  test?(note: { title: string; body: string; silent?: boolean }): Promise<DesktopNotificationTest | null>;
  /** Opens the system's notification settings; false where there is no such page. */
  openSettings?(): Promise<boolean>;
}
