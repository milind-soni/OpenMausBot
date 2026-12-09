import type { MessageAttachmentContext, PreviewImage } from "../AttachmentPreview";
import type { GalleryFile } from "../AttachmentGallery";

/** An image or a clip from a message, as the side pane and its full view show it. Renderer-only. */
export type MediaPaneItem =
  | { kind: "image"; image: PreviewImage; images?: readonly PreviewImage[]; initialIndex?: number; message?: MessageAttachmentContext }
  | { kind: "video"; file: GalleryFile; message: MessageAttachmentContext; poster?: string };

export interface Playback { time: number; playing: boolean }

const MEMORY_LIMIT = 64;
/** Sets `key` as the newest entry of `map`, dropping the oldest beyond a fixed bound. */
export function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MEMORY_LIMIT) map.delete(map.keys().next().value!);
}

/** Where each clip was when it last changed place, so it carries on from there. Renderer memory only. */
const playback = new Map<string, Playback>();

export function videoKey(message: MessageAttachmentContext, path: string): string {
  return `video:${message.threadId}:${message.messageId}:${path}`;
}

export const mediaKey = (item: MediaPaneItem): string => item.kind === "image" ? `image:${item.image.src}` : videoKey(item.message, item.file.path);

export function rememberPlayback(key: string, at: Playback): void {
  remember(playback, key, { time: Number.isFinite(at.time) && at.time > 0 ? at.time : 0, playing: at.playing });
}

export function readPlayback(key: string): Playback | undefined {
  return playback.get(key);
}

export function forgetPlayback(): void {
  playback.clear();
}
