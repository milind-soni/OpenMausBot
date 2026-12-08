import { useSyncExternalStore, type ComponentType } from "react";
import type { LucideIcon } from "lucide-react";

import type { MediaPaneItem } from "./media-item";

/**
 * What the tab shares with a surface (v1: the lifecycle an editor needs, nothing about editing itself):
 * - one decoded element: `mountVideo` shows the clip's single <video> (media-element.ts) wherever the surface asks, so
 *   switching surfaces, or beside <-> full, never reloads it or loses its place;
 * - a layer over the stage and a slot in the tab's header for the surface's own buttons;
 * - `setDirty`, this surface's unsaved work: closing, replacing, moving the chat to another conversation or another panel
 *   taking the pane's side asks the person in the tab before throwing it away.
 * Comments, applying edits, playback control and frame capture are for later and not part of this contract yet.
 */
export interface MediaController {
  item: MediaPaneItem;
  full: boolean;
  /** True for the surface on screen; a surface switched away from stays mounted (its drafts kept) but hidden. */
  active: boolean;
  mountVideo: (container: HTMLElement) => () => void;
  overlay: HTMLElement | null;
  headerActions: HTMLElement | null;
  setDirty: (dirty: boolean) => void;
}

/** What any surface in the media tab gets: the viewer today, an image or video editor later. A surface draws inside the
 * tab's stage and never knows whether the stage is beside the chat or full screen. */
export interface MediaSurfaceProps {
  item: MediaPaneItem;
  /** True while the stage fills the window. */
  full: boolean;
  /** Step to another image of the same message (viewer only); undefined when there is just one. */
  onNavigate?: (step: -1 | 1) => void;
  controller: MediaController;
}

export interface MediaSurface {
  id: string;
  /** Short label for the switch in the tab's toolbar, as a locale key or plain text. */
  label: string;
  Icon: LucideIcon;
  Component: ComponentType<MediaSurfaceProps>;
  /** Which items it can take; the viewer takes every item. */
  accepts?: (item: MediaPaneItem) => boolean;
  /** Opens on this surface instead of View for these items (say, an editor for a draft image). */
  defaultFor?: (item: MediaPaneItem) => boolean;
  /** The pane width it opens at (within the window): widened once, not a floor, so the person can still drag it narrower. */
  preferredWidth?: number;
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
