// Show and tell recordings' videos, played back from the composer's chip. They stay on this page only, as object URLs
// by chip id; a send carries the frames and the timeline, never the video.
import { useSyncExternalStore } from "react";

const videos = new Map<string, string>();
const listeners = new Set<() => void>();
const tell = () => { for (const listener of listeners) listener(); };

export function keepRecordingVideo(id: string, bytes: Uint8Array): void {
  dropRecordingVideo(id);
  videos.set(id, URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "video/mp4" })));
  tell();
}

export function dropRecordingVideo(id: string): void {
  const url = videos.get(id);
  if (!url) return;
  URL.revokeObjectURL(url);
  videos.delete(id);
  tell();
}

export function useRecordingVideo(id: string): string | null {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => videos.get(id) ?? null, () => null);
}
