import { useSyncExternalStore } from "react";

import { watchFilePreview } from "@/lib/file-preview";
import { t } from "@/lib/i18n";
import { speaker } from "@/lib/tts";
import type { MessageAttachmentContext } from "../AttachmentPreview";
import type { GalleryFile } from "../AttachmentGallery";
import { mediaKey, rememberPlayback, readPlayback } from "./media-item";

/**
 * One <video> per clip, shared by every place that shows it: the card in the chat, the pane beside the chat, its full
 * view, and later an editor. Showing it somewhere moves the element there, so a playing clip keeps playing with no second
 * download, no black frame and no audio gap. Moving a media element within one task never takes it out of the document,
 * so the browser does not pause it.
 *
 * Places register (`hostVideo`) with a role ("card" or "viewer"); the clip shows in whichever place last claimed it
 * (registering claims, and `claimVideo` claims again for a button that names its destination). The other places show
 * the frame it left on and a way to take it back. When the place showing it goes, the clip goes back to the last other
 * place still registered; with no place left it is released: paused, its source dropped (freeing the decoder and any
 * blob), its position kept for next time.
 *
 * Who is making sound is one decision for the whole chat: a clip claims the Speaker (as voice notes and read-aloud do),
 * so starting any of them pauses the others. Live streams (the Computer screen) are not media this module touches.
 */
export type VideoStatus = "loading" | "ready" | "error";
export type HostRole = "card" | "viewer";

export interface VideoEntry {
  key: string;
  video: HTMLVideoElement;
  status: VideoStatus;
  error?: string;
  tooLarge?: boolean;
  /** The address the clip plays from: this message's own media link, or a blob URL this module made. */
  source?: string;
  name: string;
  /** A still of the frame on screen when the clip last left a place, shown there meanwhile. */
  still?: string;
  hosts: { container: HTMLElement; role: HostRole }[];
  /** Play as soon as the clip is in and on screen (a click that opened a clip not loaded yet). */
  playWhenReady?: boolean;
  /** The browser refused to start it without a gesture: the place shows a Play button. */
  blocked?: boolean;
  playing?: boolean;
  /** Loaded but the browser cannot play it: retrying will not help; saving its source still works. */
  undecodable?: boolean;
  /** A play that was asked for when the link failed: Retry asks for it again. */
  retryPlay?: boolean;
}

type Loader = (file: GalleryFile, message: MessageAttachmentContext, signal: AbortSignal) => Promise<Blob | string>;

const entries = new Map<string, VideoEntry>();
/** Each clip's hold on the chat's one voice while it plays. */
const voices = new WeakMap<HTMLVideoElement, () => void>();
function giveBackVoice(video: HTMLVideoElement): void {
  voices.get(video)?.();
  voices.delete(video);
}
const controllers = new Map<string, AbortController>();
/** Each clip's readers, so one clip changing wakes only the cards and stages showing it. */
const listeners = new Map<string, Set<() => void>>();
const versions = new Map<string, number>();
const notify = (key: string) => {
  versions.set(key, (versions.get(key) ?? 0) + 1);
  for (const listener of listeners.get(key) ?? []) listener();
};

export function useVideoEntry(key: string): VideoEntry | undefined {
  useSyncExternalStore(
    (listener) => {
      let set = listeners.get(key);
      if (!set) listeners.set(key, set = new Set());
      set.add(listener);
      return () => { set.delete(listener); if (!set.size) listeners.delete(key); };
    },
    () => versions.get(key) ?? 0,
    () => 0,
  );
  return entries.get(key);
}

export const videoEntry = (key: string): VideoEntry | undefined => entries.get(key);
/** The place showing the clip now. */
export const shownIn = (entry: VideoEntry | undefined): HTMLElement | undefined => entry?.hosts.at(-1)?.container;

/** Starts the clip now if it may play here; a refusal is shown, never swallowed. */
function startPlayback(entry: VideoEntry): void {
  entry.playWhenReady = false;
  const started = entry.video.play();
  if (!started) return;
  started.then(() => {
    if (entry.blocked) { entry.blocked = false; notify(entry.key); }
  }, (reason: unknown) => {
    if (entries.get(entry.key) !== entry || (reason as { name?: string } | null)?.name === "AbortError") return;
    entry.blocked = true;
    notify(entry.key);
  });
}

/** A pending play runs once the clip has its source and sits in a place on screen. */
function consumePendingPlay(entry: VideoEntry): void {
  if (entry.playWhenReady && entry.video.getAttribute("src") && entry.video.isConnected) startPlayback(entry);
}

/** Starts loading a clip once and gives back its entry; a clip already loading or loaded is reused as it is. A failed
 * one starts a fresh request. */
export function ensureVideo(key: string, file: GalleryFile, message: MessageAttachmentContext, load: Loader): VideoEntry {
  const existing = entries.get(key);
  if (existing && existing.status !== "error") return existing;
  const video = existing?.video ?? document.createElement("video");
  if (!existing) {
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.tabIndex = 0;
    video.setAttribute("aria-label", t("attach.previewVideo", { name: file.name }));
    video.className = "relative block max-h-full max-w-full outline-none transition-opacity duration-150 focus-visible:ring-2 focus-visible:ring-accent/60 motion-reduce:transition-none";
    video.dataset.mediaVideo = key;
    video.addEventListener("play", () => {
      const entry = entries.get(key);
      // Claim the chat's one voice: read-aloud, a voice note, a sound file or another clip stops.
      giveBackVoice(video);
      voices.set(video, speaker.claimExternalVoice(() => video.pause()));
      if (entry) { entry.playing = true; entry.blocked = false; notify(key); }
    });
    // Only the clip's live element writes its place: a released one's late events (its pause after load() reset the
    // time) never overwrite where it was.
    const save = () => { if (entries.get(key)?.video === video) rememberPlayback(key, { time: video.currentTime, playing: !video.paused && !video.ended }); };
    const stopped = (event: Event) => {
      // A pause event the browser queued before the clip played again is stale.
      if (event.type === "pause" && !video.paused) return;
      save();
      giveBackVoice(video);
      const entry = entries.get(key);
      if (entry?.playing) { entry.playing = false; notify(key); }
    };
    video.addEventListener("pause", stopped);
    video.addEventListener("ended", stopped);
    video.addEventListener("seeked", save);
    let last = 0;
    video.addEventListener("timeupdate", () => { if (Math.abs(video.currentTime - last) >= 1) { last = video.currentTime; save(); } });
    video.addEventListener("loadedmetadata", () => {
      const at = readPlayback(key);
      if (at && at.time > 0 && at.time < (video.duration || Infinity)) video.currentTime = at.time;
    });
    video.addEventListener("loadeddata", () => {
      const entry = entries.get(key);
      video.style.opacity = "";
      if (entry && entry.status !== "ready") { entry.status = "ready"; notify(key); }
    });
    video.addEventListener("error", () => {
      const entry = entries.get(key);
      if (!entry || !video.getAttribute("src")) return;
      // The bytes came but will not play here: no dead player, the place offers the same link to save instead.
      entry.status = "error";
      entry.error = t("attach.videoUnavailable");
      entry.undecodable = true;
      video.remove();
      notify(key);
    });
  }
  const entry: VideoEntry = existing ?? { key, video, status: "loading", name: file.name, hosts: [] };
  entry.status = "loading";
  entry.error = undefined;
  entry.tooLarge = false;
  entry.undecodable = false;
  entry.blocked = false;
  // Retry asks again for the play the failed request had.
  if (entry.retryPlay) { entry.playWhenReady = true; entry.retryPlay = false; }
  entries.set(key, entry);
  // Until its first frame the clip is see-through, so the still or poster behind it shows instead of a black box.
  video.style.opacity = "0";
  const controller = new AbortController();
  controllers.get(key)?.abort();
  controllers.set(key, controller);
  load(file, message, controller.signal).then((loaded) => {
    if (controller.signal.aborted) return;
    if (entry.source?.startsWith("blob:")) URL.revokeObjectURL(entry.source);
    entry.source = typeof loaded === "string" ? loaded : URL.createObjectURL(loaded);
    video.src = entry.source;
    consumePendingPlay(entry);
    notify(key);
  }).catch((reason: unknown) => {
    if (controller.signal.aborted) return;
    entry.status = "error";
    // A failed clip asks for no play (so an idle card can let it go); Retry restores it.
    entry.retryPlay = entry.playWhenReady;
    entry.playWhenReady = false;
    entry.error = reason instanceof Error ? reason.message : t("attach.videoUnavailable");
    entry.tooLarge = (reason as { code?: unknown } | null)?.code === "file_too_large";
    notify(key);
  }).finally(() => { if (controllers.get(key) === controller) controllers.delete(key); });
  notify(key);
  return entry;
}

/** The clip a click is opening before any place shows it. A newer open replaces it, and a replaced clip that no place
 * ever showed is released (its request, blob and pending play with it). */
let pendingOpen: string | null = null;
export function openingVideo(key: string): void {
  const previous = pendingOpen;
  pendingOpen = key;
  if (previous && previous !== key) {
    const stale = entries.get(previous);
    if (stale && stale.hosts.length === 0) releaseVideo(previous);
  }
}

/** The open is over before any place showed the clip (an image or a close took the preview, the viewer did not load):
 * a clip nothing shows is released. */
export function abandonOpening(keep?: string): void {
  if (!pendingOpen || pendingOpen === keep) return;
  const stale = entries.get(pendingOpen);
  pendingOpen = null;
  if (stale && stale.hosts.length === 0) releaseVideo(stale.key);
}
watchFilePreview((preview) => abandonOpening(preview?.media?.kind === "video" ? mediaKey(preview.media) : undefined));

/** Plays the clip now, or as soon as it is in and on screen. */
export function requestPlay(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  entry.playWhenReady = true;
  consumePendingPlay(entry);
  notify(key);
}

/** A gesture's own play (the Play button shown after a refusal). */
export function playNow(key: string): void {
  const entry = entries.get(key);
  if (entry) startPlayback(entry);
}

/** A still of what the clip shows now, for the place it is leaving; null before its first frame or on a tainted frame. */
export function captureStill(video: HTMLVideoElement): string | null {
  if (video.readyState < 2 || !video.videoWidth) return null;
  try {
    const scale = Math.min(1, 640 / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.82);
  } catch {
    return null;
  }
}

/** Moves the clip into a place on the page. Never into one that is not on the page yet: a real browser pauses a playing
 * clip taken out of the document; that place gets it once it is placed (videoHostConnected). */
function moveTo(entry: VideoEntry, container: HTMLElement): void {
  if (entry.video.parentElement === container || !container.isConnected) return;
  if (entry.video.parentElement) {
    const still = captureStill(entry.video);
    if (still) entry.still = still;
  }
  container.appendChild(entry.video);
}

/** Registers `container` as a place for the clip and shows it there until the returned function runs. */
export function hostVideo(key: string, container: HTMLElement, role: HostRole = "viewer"): () => void {
  const entry = entries.get(key);
  if (!entry) return () => {};
  if (pendingOpen === key) pendingOpen = null;
  entry.hosts = [...entry.hosts.filter((host) => host.container !== container), { container, role }];
  moveTo(entry, container);
  consumePendingPlay(entry);
  // A place mounted detached (the pane's stage before its slot is placed) takes the clip once placed; the pane says so
  // right after placing it, and this catches any other host placed in the same task.
  if (!container.isConnected) queueMicrotask(() => videoHostConnected(key));
  notify(key);
  return () => {
    if (entries.get(key) !== entry) return;
    const wasShown = shownIn(entry) === container;
    entry.hosts = entry.hosts.filter((host) => host.container !== container && host.container.isConnected);
    const back = shownIn(entry);
    if (wasShown || !entry.video.isConnected) {
      if (back) moveTo(entry, back);
      else {
        // Released only if no place takes it within this task: a place handing over to the next in one commit (or React
        // remounting an effect) must not drop a playing clip.
        queueMicrotask(() => { if (entries.get(key) === entry && entry.hosts.length === 0) releaseVideo(key); });
      }
    }
    notify(key);
  };
}

/** The place showing the clip has just been put on the page: the clip moves there (from wherever it still was, on the
 * page all along) and a play asked for starts. */
export function videoHostConnected(key: string): void {
  const entry = entries.get(key);
  const target = shownIn(entry);
  if (!entry || !target?.isConnected) return;
  moveTo(entry, target);
  consumePendingPlay(entry);
}

/** A button that names where the clip should play (Play here, Show beside, Show here) takes it there. */
export function claimVideo(key: string, role: HostRole): boolean {
  const entry = entries.get(key);
  const host = entry && [...entry.hosts].reverse().find((candidate) => candidate.role === role);
  if (!entry || !host) return false;
  entry.hosts = [...entry.hosts.filter((candidate) => candidate !== host), host];
  moveTo(entry, host.container);
  consumePendingPlay(entry);
  notify(key);
  return true;
}

/** Frees the clip's decoder and blob and forgets the element; its place and last still are kept for the next play. */
export function releaseVideo(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  if (pendingOpen === key) pendingOpen = null;
  controllers.get(key)?.abort();
  controllers.delete(key);
  const { video } = entry;
  if (video.getAttribute("src")) {
    rememberPlayback(key, { time: video.currentTime, playing: false });
    const still = captureStill(video);
    if (still) entry.still = still;
  }
  entry.playWhenReady = false;
  entries.delete(key);
  // The speaker never holds an element that has gone.
  giveBackVoice(video);
  video.pause();
  video.removeAttribute("src");
  video.load?.();
  video.remove();
  if (entry.source?.startsWith("blob:")) URL.revokeObjectURL(entry.source);
  if (entry.still) {
    stills.delete(key);
    stills.set(key, entry.still);
    while (stills.size > STILL_LIMIT) stills.delete(stills.keys().next().value!);
  }
  notify(key);
}

/** Last stills of released clips, so a card scrolled back into view shows where it stopped. Bounded. */
const stills = new Map<string, string>();
const STILL_LIMIT = 64;
export function lastStill(key: string): string | undefined {
  return entries.get(key)?.still ?? stills.get(key);
}

/** How many clips hold a decoder right now: for tests and the memory check. */
export const liveVideoCount = (): number => [...entries.values()].filter((entry) => entry.video.getAttribute("src")).length;

export function forgetVideos(): void {
  for (const key of entries.keys()) releaseVideo(key);
  stills.clear();
  pendingOpen = null;
}
