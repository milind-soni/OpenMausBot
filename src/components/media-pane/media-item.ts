import type { MessageAttachmentContext, PreviewImage } from "../AttachmentPreview";
import type { GalleryFile } from "../AttachmentGallery";

/** An image or a clip from a message, as the side pane and its full view show it. Renderer-only. */
export type MediaPaneItem =
  | { kind: "image"; image: PreviewImage; images?: readonly PreviewImage[]; message?: MessageAttachmentContext }
  | { kind: "video"; file: GalleryFile; message: MessageAttachmentContext; poster?: string };

export interface Playback { time: number; playing: boolean }

/** Where each clip was when it changed place (inline -> side -> full and back), so it carries on from there instead of
 * starting over. Keyed by message and path; renderer memory only, gone on reload. */
const playback = new Map<string, Playback>();
const PLAYBACK_LIMIT = 64;

export const mediaKey = (item: MediaPaneItem): string => item.kind === "image"
  ? `image:${item.image.src}`
  : `video:${item.message.threadId}:${item.message.messageId}:${item.file.path}`;

export function videoKey(message: MessageAttachmentContext, path: string): string {
  return `video:${message.threadId}:${message.messageId}:${path}`;
}

export function rememberPlayback(key: string, at: Playback): void {
  playback.delete(key);
  playback.set(key, { time: Number.isFinite(at.time) && at.time > 0 ? at.time : 0, playing: at.playing });
  while (playback.size > PLAYBACK_LIMIT) playback.delete(playback.keys().next().value!);
}

export function readPlayback(key: string): Playback | undefined {
  return playback.get(key);
}

export function forgetPlayback(): void {
  playback.clear();
}

/** The one clip playing in the pane pauses the same clip inline, and the other way round: two copies never talk over each
 * other. A clip announces itself when it starts; every other copy with the same key pauses. */
const players = new Map<string, Set<HTMLVideoElement>>();

export function claimPlayer(key: string, video: HTMLVideoElement): () => void {
  let set = players.get(key);
  if (!set) players.set(key, set = new Set());
  set.add(video);
  const onPlay = () => {
    for (const other of players.get(key) ?? []) if (other !== video && !other.paused) other.pause();
  };
  video.addEventListener("play", onPlay);
  return () => {
    video.removeEventListener("play", onPlay);
    set.delete(video);
    if (!set.size) players.delete(key);
  };
}
