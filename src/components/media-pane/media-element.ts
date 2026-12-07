import { useSyncExternalStore } from "react";

import { t } from "@/lib/i18n";
import type { MessageAttachmentContext } from "../AttachmentPreview";
import type { GalleryFile } from "../AttachmentGallery";
import { rememberPlayback, readPlayback } from "./media-item";

/**
 * One <video> per clip, shared by every place that shows it: the card in the chat, the pane beside the chat, its full
 * view, and later an editor. Showing it somewhere moves the element there (`hostVideo`), so a playing clip keeps playing
 * with no second download, no black frame and no audio gap. Moving a media element within one task never takes it out
 * of the document, so the browser does not pause it.
 *
 * The last place to ask for it shows it; when that place goes the clip goes back to the one before. With no place left
 * the clip is released: paused, its source dropped (freeing the decoder and any blob), its position kept for next time.
 */
export type VideoStatus = "loading" | "ready" | "error";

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
  hosts: HTMLElement[];
  /** Play as soon as the source is in (a click that opened a clip not loaded yet). */
  playWhenReady?: boolean;
  /** Loaded but the browser cannot play it: retrying will not help; saving its source still works. */
  undecodable?: boolean;
}

type Loader = (file: GalleryFile, message: MessageAttachmentContext, signal: AbortSignal) => Promise<Blob | string>;

const entries = new Map<string, VideoEntry>();
const controllers = new Map<string, AbortController>();
const listeners = new Set<() => void>();
let version = 0;
const notify = () => { version++; for (const listener of listeners) listener(); };

export function useVideoEntry(key: string): VideoEntry | undefined {
  useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => version,
    () => version,
  );
  return entries.get(key);
}

export const videoEntry = (key: string): VideoEntry | undefined => entries.get(key);

/** The one clip playing anywhere: starting one pauses every other clip and any sound playing in the chat, so two never
 * talk over each other. */
export function pauseOtherMedia(playing: HTMLMediaElement): void {
  for (const entry of entries.values()) if (entry.video !== playing && !entry.video.paused) entry.video.pause();
  for (const other of document.querySelectorAll("video, audio")) {
    if (other !== playing && other instanceof HTMLMediaElement && !other.paused) other.pause();
  }
}

/** Starts loading a clip once and gives back its entry; a clip already loading or loaded is reused as it is. */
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
    video.addEventListener("play", () => pauseOtherMedia(video));
    const save = () => rememberPlayback(key, { time: video.currentTime, playing: !video.paused && !video.ended });
    video.addEventListener("pause", save);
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
      if (entry && entry.status !== "ready") { entry.status = "ready"; notify(); }
    });
    video.addEventListener("error", () => {
      const entry = entries.get(key);
      if (!entry || !video.getAttribute("src")) return;
      // The bytes came but will not play here: no dead player, the place offers the same link to save instead.
      entry.status = "error";
      entry.error = t("attach.videoUnavailable");
      entry.undecodable = true;
      video.remove();
      notify();
    });
  }
  const entry: VideoEntry = existing ?? { key, video, status: "loading", name: file.name, hosts: [] };
  entry.status = "loading";
  entry.error = undefined;
  entry.tooLarge = false;
  entry.undecodable = false;
  entries.set(key, entry);
  // Until its first frame the clip is see-through, so the still or poster behind it shows instead of a black box.
  video.style.opacity = "0";
  const controller = new AbortController();
  controllers.get(key)?.abort();
  controllers.set(key, controller);
  load(file, message, controller.signal).then((loaded) => {
    if (controller.signal.aborted) return;
    entry.source = typeof loaded === "string" ? loaded : URL.createObjectURL(loaded);
    video.src = entry.source;
    // A clip plays once it is somewhere on screen: one started while detached can be paused by the browser.
    if (entry.playWhenReady && video.isConnected) { entry.playWhenReady = false; void video.play()?.catch(() => undefined); }
    notify();
  }).catch((reason: unknown) => {
    if (controller.signal.aborted) return;
    entry.status = "error";
    entry.error = reason instanceof Error ? reason.message : t("attach.videoUnavailable");
    entry.tooLarge = (reason as { code?: unknown } | null)?.code === "file_too_large";
    notify();
  }).finally(() => { if (controllers.get(key) === controller) controllers.delete(key); });
  notify();
  return entry;
}

/** Plays the clip now, or as soon as its source is in. */
export function requestPlay(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  if (entry.video.getAttribute("src") && entry.video.isConnected) void entry.video.play()?.catch(() => undefined);
  else entry.playWhenReady = true;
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

/** Shows the clip in `container` until the returned function runs; then it goes back to the place before, or is released. */
export function hostVideo(key: string, container: HTMLElement): () => void {
  const entry = entries.get(key);
  if (!entry) return () => {};
  const leaving = entry.video.parentElement;
  if (leaving && leaving !== container) {
    const still = captureStill(entry.video);
    if (still) entry.still = still;
  }
  entry.hosts = [...entry.hosts.filter((host) => host !== container), container];
  if (entry.video.parentElement !== container) container.appendChild(entry.video);
  if (entry.playWhenReady && entry.video.getAttribute("src") && entry.video.isConnected) {
    entry.playWhenReady = false;
    void entry.video.play()?.catch(() => undefined);
  }
  notify();
  return () => {
    const current = entries.get(key);
    if (current !== entry) return;
    entry.hosts = entry.hosts.filter((host) => host !== container && host.isConnected);
    const back = entry.hosts.at(-1);
    if (entry.video.parentElement === container || !entry.video.isConnected) {
      if (back) {
        const still = captureStill(entry.video);
        if (still) entry.still = still;
        back.appendChild(entry.video);
      } else {
        // Released only if no place takes it within this task: a place handing over to the next in one commit (or React
        // remounting an effect) must not drop a playing clip.
        queueMicrotask(() => { if (entries.get(key) === entry && entry.hosts.length === 0) releaseVideo(key); });
      }
    }
    notify();
  };
}

/** Where the clip is shown now: the place that asked last, if still on screen. */
export const videoHost = (key: string): HTMLElement | undefined => entries.get(key)?.hosts.at(-1);

/** Frees the clip's decoder and blob and forgets the element; its place and last still are kept for the next play. */
export function releaseVideo(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  controllers.get(key)?.abort();
  controllers.delete(key);
  const { video } = entry;
  if (video.getAttribute("src")) {
    rememberPlayback(key, { time: video.currentTime, playing: false });
    const still = captureStill(video);
    if (still) entry.still = still;
  }
  video.pause();
  video.removeAttribute("src");
  video.load?.();
  video.remove();
  if (entry.source?.startsWith("blob:")) URL.revokeObjectURL(entry.source);
  entries.delete(key);
  if (entry.still) {
    stills.delete(key);
    stills.set(key, entry.still);
    while (stills.size > STILL_LIMIT) stills.delete(stills.keys().next().value!);
  }
  notify();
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
}
