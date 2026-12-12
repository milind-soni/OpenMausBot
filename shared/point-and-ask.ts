/** Point and ask's switch on Settings, as this Mac's app reports it (electron/point-main.mjs). */
export interface PointAndAskState {
  /** False hides the setting: not a Mac, this desktop is a remote client, or this computer's bots moved to My Cloud. */
  available: boolean;
  enabled: boolean;
  /** macOS lets this app use Accessibility, which the hold needs. */
  accessibility: boolean;
}

/** `window.ogb.pointAndAsk` on this Mac app's own page. */
export interface PointAndAskBridge {
  state(): Promise<PointAndAskState>;
  set(enabled: boolean): Promise<PointAndAskState>;
}

/** A capture as the input is told of it (electron/point-main.mjs): its number, the pick a send carries, and its app. */
export interface PointCaptureView {
  id: number;
  pick: import("./screen-pick").ScreenPick;
  app: string | null;
  /** The app's icon, a small PNG data URL. */
  icon: string | null;
}

/** A capture's picture: the JPEG's bytes, or why there is none (`asked`: the person already chose about Screen Recording). */
export type PointPictureView =
  | { id: number; bytes: Uint8Array; width: number; height: number }
  | { id: number; error: "no-access" | "failed"; asked?: boolean };

export type PointCardMessage =
  | { kind: "capture"; value: PointCaptureView }
  | { kind: "picture"; value: PointPictureView }
  | { kind: "access"; value: { screenRecording: boolean; asked: boolean } }
  /** The input closed: the next capture starts afresh. */
  | { kind: "reset"; value: undefined };

/** What `window.ogb.pointCaptures` hears: a capture, its picture, or `drop` for a capture the input took after all. */
export type PointMainMessage = Extract<PointCardMessage, { kind: "capture" | "picture" }> | { kind: "drop"; value: { id: number } };

/** `window.ogb.pointCaptures` (this app's own page only): the callback hears each capture and picture while this app's
 * window is in front, and answers true only once a single bot's message box that can be seen took a capture as a chip;
 * any other answer, or none in time, sends the capture to the input. */
export type PointCapturesBridge = (callback: (message: PointMainMessage) => boolean | Promise<boolean>) => () => void;

/** `window.pointCard`, the input page's own bridge (electron/point-preload.cjs). */
export interface PointCardBridge {
  listen(callback: (message: PointCardMessage) => void): () => void;
  close(): void;
  /** The page's size, its shadow included. */
  size(width: number, height: number): void;
  /** `busy`: a reply is on its way, so a click elsewhere leaves the chat open. */
  mode(chat: boolean, busy: boolean): void;
  drag(dx: number, dy: number): void;
  /** The pointer's look: the accent as "#rrggbb", light or dark, and the bot's name beside it. */
  look(accent: string, dark: boolean, bot: string): void;
  allowScreen(): void;
  openInApp(botId: string, threadId: string): void;
}
