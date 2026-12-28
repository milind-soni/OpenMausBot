import { isPlaceId, placeKeyOfFile } from "../../shared/place-ids";
import { isLoopbackHost } from "../../shared/private-host";
import { SMALL_PICTURE_SIDES, type SmallPictureSide } from "../../shared/small-picture";

const ATTACHMENT = /^\/api\/attachments\/([^/?#]+\.(?:png|jpe?g))$/i;
const MESSAGE_PICTURE = /^\/api\/threads\/([^/?#]+)\/messages\/[^/?#]+\/(?:image$|file\?preview=1&)/;

const decoded = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };

/** The desktop app shows another computer's server at a loopback address too; such a page gets no `remoteClient`, or an active one. */
const tunnelled = (): boolean => { const app = globalThis.window?.ogb; return app !== undefined && app.remoteClient?.active !== false; };

/** Whether the picture's bytes cross a network to this page: not for the desktop app's own server, unless the file is
 * one of a place it stands in for. */
function comesFromAfar(src: string): boolean {
  const file = ATTACHMENT.exec(src)?.[1], thread = MESSAGE_PICTURE.exec(src)?.[1];
  if (file === undefined && thread === undefined) return false;
  if (typeof location === "undefined") return false;
  return !isLoopbackHost(location.hostname) || tunnelled() || (file !== undefined ? placeKeyOfFile(decoded(file)) !== null : isPlaceId(decoded(thread!)));
}

const SHARP_ENOUGH_DOTS_PER_PIXEL = 2;

/** The side to ask for when a picture's short side is drawn `cssPixels` long, or null for the picture itself. */
export function smallSideFor(src: string, cssPixels: number): SmallPictureSide | null {
  if (!comesFromAfar(src)) return null;
  const needed = cssPixels * Math.min(SHARP_ENOUGH_DOTS_PER_PIXEL, Math.max(1, globalThis.devicePixelRatio || 1));
  return SMALL_PICTURE_SIDES.find((side) => side >= needed) ?? null;
}

/** `src`, or its small copy when that is sharp on this screen with the short side drawn `cssPixels` long. */
export function smallPictureSrc(src: string, cssPixels: number): string {
  const side = smallSideFor(src, cssPixels);
  return side === null ? src : `${src}${src.includes("?") ? "&" : "?"}side=${side}`;
}

/** The same for a file read through its message (requestMessageFile), which names no picture address. */
export const smallMessageFileSide = (threadId: string, cssPixels: number): SmallPictureSide | null =>
  smallSideFor(`/api/threads/${encodeURIComponent(threadId)}/messages/any/image`, cssPixels);

/** Styles that show the small copy in a full view's own picture until its bytes are here, so both have one size and one
 * zoom; undefined when there is none. */
export function smallPictureBeneath(src: string): { backgroundImage: string; backgroundSize: string } | undefined {
  const small = smallPictureSrc(src, 288);
  return small === src ? undefined : { backgroundImage: `url(${JSON.stringify(small)})`, backgroundSize: "100% 100%" };
}
