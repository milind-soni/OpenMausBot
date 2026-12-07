/**
 * MausBot: painted stills with a lit finish (fluffy, matte, metallic), kept by everything they show.
 *
 * A still with a finish is a WebGL render copied into the avatar's canvas. A list that remounts (a
 * sidebar switching views, a row scrolling back in) would render every one again, one a frame;
 * one it has painted before is copied back from here at once instead.
 */
import type { CanvasSurface, Square } from './paint.ts';

interface Still {
  bitmap: HTMLCanvasElement;
  layout: string;
  fit: Square | null;
  left: number;
  top: number;
}

/** Stills kept, most recently used last: a sidebar's worth in a few looks each. */
export const MAX_STILLS = 96;
/** Stills wider than this (CSS px) aren't kept: few repeat, and each holds a large bitmap. */
export const MAX_STILL_SIZE = 128;

const stills = new Map<string, Still>();

/** The cache key for a still, or null when it can't be kept (too large, or a color the theme resolves). */
export function stillKey(size: number, parts: readonly unknown[]): string | null {
  if (size <= 0 || size > MAX_STILL_SIZE) return null;
  return JSON.stringify([size, typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, ...parts]);
}

export function hasStill(key: string | null): boolean {
  return key !== null && stills.has(key);
}

/** Keep what `surface` shows now under `key`. */
export function keepStill(key: string | null, surface: CanvasSurface | null) {
  if (key === null || !surface || surface.canvas.width === 0) return;
  const bitmap = document.createElement('canvas');
  bitmap.width = surface.canvas.width;
  bitmap.height = surface.canvas.height;
  const ctx = bitmap.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(surface.canvas, 0, 0);
  stills.delete(key);
  stills.set(key, { bitmap, layout: surface.layout, fit: surface.fit, left: surface.left, top: surface.top });
  if (stills.size > MAX_STILLS) stills.delete(stills.keys().next().value!);
}

/** Show the still kept under `key` on `surface`; false when there is none. */
export function restoreStill(key: string | null, surface: CanvasSurface): boolean {
  const still = key === null ? undefined : stills.get(key);
  if (!still || !surface.ctx) return false;
  stills.delete(key!);
  stills.set(key!, still);
  const { canvas, ctx } = surface;
  const dpr = window.devicePixelRatio || 1;
  // Setting the size clears the bitmap, as paintCanvas does when it lays one out.
  canvas.width = still.bitmap.width;
  canvas.height = still.bitmap.height;
  canvas.style.left = `${still.left / dpr}px`;
  canvas.style.top = `${still.top / dpr}px`;
  canvas.style.width = `${still.bitmap.width / dpr}px`;
  canvas.style.height = `${still.bitmap.height / dpr}px`;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(still.bitmap, 0, 0);
  Object.assign(surface, { layout: still.layout, fit: still.fit, left: still.left, top: still.top });
  return true;
}

/** Forget every kept still (tests). */
export function clearStills() {
  stills.clear();
}
