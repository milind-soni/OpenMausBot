import { useEffect, useState, useSyncExternalStore, type ComponentType } from "react";
import type { LucideIcon } from "lucide-react";

import type { MediaPaneItem } from "./media-item";

/** A note the person leaves on the media (v2): free text, optionally at a moment of a clip or on a region of the frame
 * (0..1 of its width and height). */
export interface MediaComment { text: string; at?: number; region?: { x: number; y: number; w: number; h: number } }

/** What an editor hands back when the person applies a change (v2): the new file and whatever the editor wants kept. */
export interface MediaEdit { kind: string; result?: Blob; data?: unknown }

/**
 * Everything a surface shares with the tab, so View and Edit work on one thing:
 * - one decoded element: `mountVideo` shows the clip's single <video> (media-element.ts) wherever the surface asks, so
 *   switching surfaces, or beside <-> full, never reloads it or loses its place;
 * - the live item and its revision, which a registered source (`registerMediaItemSource`) bumps when the file changes;
 * - a layer over the stage for marks, crop boxes and comment pins, and a slot in the tab's header for the surface's own
 *   buttons;
 * - the host's hooks for sending a comment into the conversation and applying an edit;
 * - `setDirty`, so closing the tab asks before throwing away unsaved work.
 */
export interface MediaController {
  item: MediaPaneItem;
  revision: number;
  full: boolean;
  /** True for the surface on screen; a surface switched away from stays mounted (its drafts kept) but hidden. */
  active: boolean;
  mountVideo: (container: HTMLElement) => () => void;
  /** The <img> or <video> on screen now, if any. */
  element: () => HTMLImageElement | HTMLVideoElement | null;
  /** Where the clip is, in seconds; 0 for an image. */
  time: () => number;
  overlay: HTMLElement | null;
  headerActions: HTMLElement | null;
  setDirty: (dirty: boolean) => void;
  onSendComment?: (comment: MediaComment) => void;
  onApplyEdit?: (edit: MediaEdit) => void;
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
  /** The pane width it works best at; the pane widens to it (within the window) while it is on screen. */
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

/** Where a newer version of an opened item comes from (v2: an edit applied, the bot sending a new revision). Without one
 * the tab shows the item as it was clicked. */
export interface MediaItemSource {
  accepts: (item: MediaPaneItem) => boolean;
  subscribe: (item: MediaPaneItem, push: (next: MediaPaneItem) => void) => () => void;
}

const sources = new Set<MediaItemSource>();

export function registerMediaItemSource(source: MediaItemSource): () => void {
  sources.add(source);
  return () => { sources.delete(source); };
}

/** The opened item kept current by whichever source takes it, with a revision that counts the changes. */
export function useLiveMediaItem(opened: MediaPaneItem): { item: MediaPaneItem; revision: number } {
  const [live, setLive] = useState({ from: opened, item: opened, revision: 0 });
  const current = live.from === opened ? live : { from: opened, item: opened, revision: 0 };
  if (current !== live) setLive(current);
  useEffect(() => {
    const source = [...sources].find((entry) => entry.accepts(opened));
    if (!source) return;
    return source.subscribe(opened, (next) => setLive((value) => ({ from: opened, item: next, revision: value.revision + 1 })));
  }, [opened]);
  return { item: current.item, revision: current.revision };
}
