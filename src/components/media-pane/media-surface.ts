import { useSyncExternalStore, type ComponentType } from "react";
import type { LucideIcon } from "lucide-react";

import type { MediaPaneItem } from "./media-item";

/** What any surface in the media tab gets: the viewer today, an image or video editor later. A surface draws inside the
 * tab's stage and never knows whether the stage is beside the chat or full screen. */
export interface MediaSurfaceProps {
  item: MediaPaneItem;
  /** True while the stage fills the window. */
  full: boolean;
  /** Step to another image of the same message (viewer only); undefined when there is just one. */
  onNavigate?: (step: -1 | 1) => void;
}

export interface MediaSurface {
  id: string;
  /** Short label for the switch in the tab's toolbar, as a locale key or plain text. */
  label: string;
  Icon: LucideIcon;
  Component: ComponentType<MediaSurfaceProps>;
  /** Which items it can take; the viewer takes every item. */
  accepts?: (item: MediaPaneItem) => boolean;
}

/** The seam for v2: an editor registers itself here and the media tab shows a switch between "view" and it. Nothing else in
 * the app changes. The viewer is registered by MediaPaneContent so this module stays free of React components. */
const surfaces = new Map<string, MediaSurface>();
const listeners = new Set<() => void>();
let snapshot: readonly MediaSurface[] = [];

export function registerMediaSurface(surface: MediaSurface): () => void {
  surfaces.set(surface.id, surface);
  snapshot = [...surfaces.values()];
  for (const listener of listeners) listener();
  return () => {
    if (surfaces.get(surface.id) !== surface) return;
    surfaces.delete(surface.id);
    snapshot = [...surfaces.values()];
    for (const listener of listeners) listener();
  };
}

export function mediaSurfaces(): readonly MediaSurface[] {
  return snapshot;
}

export function useMediaSurfaces(item: MediaPaneItem): readonly MediaSurface[] {
  const all = useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => snapshot,
    () => snapshot,
  );
  return all.filter((surface) => !surface.accepts || surface.accepts(item));
}
