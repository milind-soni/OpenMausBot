import { useSyncExternalStore } from "react";

import { watchFilePreview } from "@/lib/file-preview";
import { t } from "@/lib/i18n";
import { speaker } from "@/lib/tts";
import type { MessageAttachmentContext } from "../AttachmentPreview";
import type { GalleryFile } from "../AttachmentGallery";
import { mediaKey, remember, rememberPlayback, readPlayback } from "./media-item";

/**
 * One <video> per clip, shared by every place that shows it (the card in the chat, the pane, its full view). Showing it
 * somewhere moves the element there: a browser pauses a media element taken out of the document, but not one moved
 * within one task, so a playing clip keeps playing with no second download.
 *
 * Places register (`hostVideo`) with a role; the clip shows in whichever place last claimed it. When that place goes,
 * the clip goes back to the last other place still registered; with no place left it is released (paused, its source
 * and blob dropped, its position kept).
 */
export type VideoStatus = "loading" | "ready" | "error";
export type HostRole = "card" | "viewer";

export interface VideoEntry {
  key: string;
  video: HTMLVideoElement;
  status: VideoStatus;
  error?: string;
  tooLarge?: boolean;
  /** The message's own media link, or a blob URL this module made. */
  source?: string;
  name: string;
  /** The frame on screen when the clip last left a place. */
  still?: string;
  hosts: { container: HTMLElement; role: HostRole }[];
  playWhenReady?: boolean;
  /** The browser refused to start it without a gesture. */
  blocked?: boolean;
  playing?: boolean;
  /** Loaded but the browser cannot play it: retrying will not help; saving its source still works. */
  undecodable?: boolean;
  retryPlay?: boolean;
}

type Loader = (file: GalleryFile, message: MessageAttachmentContext, signal: AbortSignal) => Promise<Blob | string>;

const entries = new Map<string, VideoEntry>();
const voices = new WeakMap<HTMLVideoElement, () => void>();
function giveBackVoice(video: HTMLVideoElement): void {
  voices.get(video)?.();
  voices.delete(video);
}
const controllers = new Map<string, AbortController>();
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
export const shownIn = (entry: VideoEntry | undefined): HTMLElement | undefined => entry?.hosts.at(-1)?.container;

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

function consumePendingPlay(entry: VideoEntry): void {
  if (entry.playWhenReady && entry.video.getAttribute("src") && entry.video.isConnected) startPlayback(entry);
}

/** Starts loading a clip unless it is already loading or loaded; a failed one starts a fresh request. */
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
      giveBackVoice(video);
      voices.set(video, speaker.claimExternalVoice(() => video.pause()));
      if (entry) { entry.playing = true; entry.blocked = false; notify(key); }
    });
    // A released element's late pause (after load() reset its time) must not overwrite where it was.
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
    entry.retryPlay = entry.playWhenReady;
    entry.playWhenReady = false;
    entry.error = reason instanceof Error ? reason.message : t("attach.videoUnavailable");
    entry.tooLarge = (reason as { code?: unknown } | null)?.code === "file_too_large";
    notify(key);
  }).finally(() => { if (controllers.get(key) === controller) controllers.delete(key); });
  notify(key);
  return entry;
}

/** The clip a click is opening before any place shows it; a replaced one no place ever showed is released. */
let pendingOpen: string | null = null;
export function openingVideo(key: string): void {
  const previous = pendingOpen;
  pendingOpen = key;
  if (previous && previous !== key) {
    const stale = entries.get(previous);
    if (stale && stale.hosts.length === 0) releaseVideo(previous);
  }
}

export function abandonOpening(keep?: string): void {
  if (!pendingOpen || pendingOpen === keep) return;
  const stale = entries.get(pendingOpen);
  pendingOpen = null;
  if (stale && stale.hosts.length === 0) releaseVideo(stale.key);
}
watchFilePreview((preview) => abandonOpening(preview?.media?.kind === "video" ? mediaKey(preview.media) : undefined));

export function requestPlay(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  entry.playWhenReady = true;
  consumePendingPlay(entry);
  notify(key);
}

export function playNow(key: string): void {
  const entry = entries.get(key);
  if (entry) startPlayback(entry);
}

/** Null before the first frame or on a tainted canvas. */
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

/** Never into a detached container: the browser would pause a playing clip taken out of the document. */
function moveTo(entry: VideoEntry, container: HTMLElement): void {
  if (entry.video.parentElement === container || !container.isConnected) return;
  if (entry.video.parentElement) {
    const still = captureStill(entry.video);
    if (still) entry.still = still;
  }
  container.appendChild(entry.video);
}

export function hostVideo(key: string, container: HTMLElement, role: HostRole = "viewer"): () => void {
  const entry = entries.get(key);
  if (!entry) return () => {};
  if (pendingOpen === key) pendingOpen = null;
  entry.hosts = [...entry.hosts.filter((host) => host.container !== container), { container, role }];
  moveTo(entry, container);
  consumePendingPlay(entry);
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
        // A place handing over to the next in one commit must not drop a playing clip.
        queueMicrotask(() => { if (entries.get(key) === entry && entry.hosts.length === 0) releaseVideo(key); });
      }
    }
    notify(key);
  };
}

export function videoHostConnected(key: string): void {
  const entry = entries.get(key);
  const target = shownIn(entry);
  if (!entry || !target?.isConnected) return;
  moveTo(entry, target);
  consumePendingPlay(entry);
}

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
  giveBackVoice(video);
  video.pause();
  video.removeAttribute("src");
  video.load?.();
  video.remove();
  if (entry.source?.startsWith("blob:")) URL.revokeObjectURL(entry.source);
  if (entry.still) remember(stills, key, entry.still);
  notify(key);
}

const stills = new Map<string, string>();
export function lastStill(key: string): string | undefined {
  return entries.get(key)?.still ?? stills.get(key);
}

export const liveVideoCount = (): number => [...entries.values()].filter((entry) => entry.video.getAttribute("src")).length;

export function forgetVideos(): void {
  for (const key of entries.keys()) releaseVideo(key);
  stills.clear();
  pendingOpen = null;
}
