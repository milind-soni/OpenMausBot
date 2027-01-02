/** Point and ask's switch on Settings, as this Mac's app reports it (electron/point-main.mjs). */
export interface PointAndAskState {
  /** The Mac app offers the switch locally and on the owner's My Cloud. */
  available: boolean;
  paired?: boolean;
  pointScope?: string;
  enabled: boolean;
  /** macOS lets this app use Accessibility, which the hold needs. */
  accessibility: boolean;
}

/** One local speech model as Settings lists it (electron/voice-models.mjs). */
export interface VoiceModelView {
  id: "whisper-base" | "whisper-small" | "whisper-medium" | "whisper-large" | "parakeet-v3";
  engine: "whisper" | "parakeet";
  /** The download, in bytes. */
  bytes: number;
  /** "many": Whisper's ~99 languages; "european": Parakeet's 25. */
  languages: "many" | "european";
  licence: string;
  installed: boolean;
  installing?: { done: number; total: number };
  error?: string;
}

export interface VoiceState {
  /** This Mac can run a local model (Apple Silicon); null until Show and tell's helper has said. */
  available: boolean | null;
  /** The installed model, or null for a linked folder or the system recognizer. */
  inUse: VoiceModelView["id"] | null;
  models: VoiceModelView[];
  external?: "whisper" | "parakeet" | "unknown";
}

export type VoiceAction = "state" | "install" | "cancel" | "remove" | "use";

/** `window.ogb.pointAndAsk` on the local page or the owner's My Cloud. Only the local page has voice controls. */
export interface PointAndAskBridge {
  state(): Promise<PointAndAskState>;
  set(enabled: boolean, pointScope?: string): Promise<PointAndAskState>;
  /** Show and tell's local voice models; null when Show and tell is not running here. `use` with no id: the system's
   * recognizer. */
  voice?(action: VoiceAction, id?: string | null): Promise<VoiceState | null>;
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

/** A finished screen recording (electron/point-recording.mjs): the pick a send carries, the frames its steps name, and
 * the video to play back here. Its files are already deleted; only these bytes are left. */
export interface PointRecordingView {
  id: number;
  pick: import("./demonstration").DemonstrationPick;
  frames: Array<{ name: string; bytes: Uint8Array }>;
  /** The recording as an mp4, or null when it could not be read. */
  video: Uint8Array | null;
  app: string | null;
}

/** What was said while a capture was made, by the capture's number. */
export interface PointWordsView {
  id: number;
  said: import("./screen-pick").ScreenSaid;
}

export type PointCardMessage =
  | { kind: "capture"; value: PointCaptureView }
  | { kind: "recording"; value: PointRecordingView }
  | { kind: "words"; value: PointWordsView }
  /** The input's own mic: the words so far (`partial`), or the last ones. */
  | { kind: "dictation"; value: { text?: string; partial?: boolean } }
  | { kind: "dictation-end"; value: { code?: number; reason?: string } }
  /** The first use's speech model is downloading: how far and its size, or null once it is in or gone. */
  | { kind: "voice-ready"; value: { percent: number | null; megabytes?: number } }
  | { kind: "voice-error"; value: { reason: "permission" | "download" | "transcription" } }
  | { kind: "picture"; value: PointPictureView }
  | { kind: "access"; value: { screenRecording: boolean; asked: boolean } }
  | { kind: "visible"; value: undefined }
  /** The input closed: the next capture starts afresh. */
  | { kind: "reset"; value: undefined };

/** What `window.ogb.pointCaptures` hears: a capture, its picture, or `drop` for a capture the input took after all. */
export type PointMainMessage = Extract<PointCardMessage, { kind: "capture" | "recording" | "picture" | "words" }> | { kind: "drop"; value: { id: number } };

/** `window.ogb.pointCaptures` (local page or the owner's My Cloud): the callback hears each capture, recording and picture while
 * this app's window is in front, and answers true only once a single bot's message box that can be seen took a capture
 * or a recording as a chip; any other answer, or none in time, sends it to the input. */
export type PointCapturesBridge = (callback: (message: PointMainMessage) => boolean | Promise<boolean>) => () => void;

/** `window.pointCard`, the input page's own bridge (electron/point-preload.cjs). */
export interface PointCardBridge {
  paired?: {
    scope: string;
    replies?(): Promise<false | { state: "idle" | "working" | "needs-you"; messages: Array<{ id: string; text: string }> }>;
    list?(): Promise<false | Array<{
      id: string; name: string; chiefOfStaff?: boolean; defaultBot?: { person?: string };
      mainThreadId?: string; threadId?: string;
      tasks: Array<{ threadId: string; quiet?: boolean; sharedChat?: boolean; closed?: boolean; archived?: boolean }>;
    }>>;
    create?(botId: string, sendId: string): Promise<string | false>;
    send(draft: {
      deliveryId: string; botId: string; threadId: string; text: string; pictures: Uint8Array[];
      pointed: Array<import("./screen-pick").ScreenPick | import("./demonstration").DemonstrationPick>;
    }): Promise<boolean>;
    cancel(): void;
  };
  listen(callback: (message: PointCardMessage) => void): () => void;
  /** Captures still needed by the draft or an unfinished send. Only releases IDs up to the last capture received. */
  retain?(ids: number[], through: number): void;
  close(): void;
  /** The page's size, its shadow included. */
  size(width: number, height: number): void;
  /** `busy`: a reply is on its way, so a click elsewhere leaves the chat open. */
  mode(chat: boolean, busy: boolean): void;
  drag(dx: number, dy: number): void;
  /** The pointer's look: the accent as "#rrggbb", light or dark, and the bot's name beside it. */
  look(accent: string, dark: boolean, bot: string): void;
  allowScreen(): void;
  /** The input's mic on or off: it hears with the model in use, else the system's recognizer. */
  dictate(on: boolean): void;
  /** Stops the default voice-model download while keeping any already downloaded bytes. */
  cancelVoiceDownload?(): void;
  openInApp(botId: string, threadId: string): void;
}
