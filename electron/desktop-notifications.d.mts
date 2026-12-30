export interface DesktopNotificationDenial {
  threadId: string;
  requestId: string;
  messageId: string;
}

export interface DesktopNotificationNote {
  title: string;
  body: string;
  denial?: DesktopNotificationDenial & { label: string };
  tag?: string;
  silent?: boolean;
  /** The bot's picture, on the page's own origin. */
  picture?: string;
  botId: string;
  threadId: string;
}

/** This device's switches in Settings → Notifications. */
export interface DesktopNotificationChoices {
  sounds: boolean;
  /** Banners for a finished chat reply. */
  finished: boolean;
  /** Banners for a finished scheduled run. */
  reports: boolean;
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
  /** Keeps this device's choices for the notifications main shows with no window open. Main shows none for a place until its page has called this. Absent in an app older than this page. */
  keepChoices?(choices: DesktopNotificationChoices): Promise<void>;
  /** A notification action for the page that showed the approval. */
  onDeny?(cb: (target: DesktopNotificationDenial) => void): () => void;
  /** A click on one of them brought this page up: open that thread. */
  onOpen(cb: (target: { botId: string; threadId: string }) => void): () => void;
  /** Absent in an app older than this page. Null when this page may not ask. */
  status?(): Promise<DesktopNotificationStatus | null>;
  /** Shows a banner now and reports what the system did with it; on macOS the first one is what makes macOS ask. */
  test?(note: { title: string; body: string; silent?: boolean }): Promise<DesktopNotificationTest | null>;
  /** Opens the system's notification settings; false where there is no such page. */
  openSettings?(): Promise<boolean>;
}
