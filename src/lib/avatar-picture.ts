import { botAvatarUrlFromStoredPath } from "../../shared/bot-avatar";
import { IMAGE_MAX_BYTES, imageAttachmentFromFile } from "./composer-attachments";
import { browserTools, pictureKind, type BannerTools } from "./place-banner";

/** Sharp in the 168 px editor frame at 3x zoom on a 2x screen. */
export const AVATAR_STORED_SIDE = 1024;
const SMALL_ENOUGH_BYTES = 200 * 1024;
const QUALITY = 0.9;

/** A browser that doesn't know "from-image" refuses the call, so a phone photo is never stored turned on its side. */
export const avatarTools: BannerTools = {
  ...browserTools,
  read: (file) => createImageBitmap(file, { imageOrientation: "from-image" }),
};

export function isAnimated(bytes: Uint8Array): boolean {
  const kind = pictureKind(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const name = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (kind === "image/webp") return name(12) === "VP8X" && ((bytes[20] ?? 0) & 0x02) !== 0;
  if (kind !== "image/png") return false;
  for (let at = 8; at + 8 <= bytes.length; at += 12 + view.getUint32(at)) {
    const chunk = name(at + 4);
    if (chunk === "acTL") return true;
    if (chunk === "IDAT") return false;
  }
  return false;
}

/** The picture as a bot's avatar is stored: small enough to send to every window on every load. Anything that can't be
 * made smaller without losing something (a GIF, an animation, a picture this browser can't read) comes back unchanged. */
export async function avatarPicture(file: File, tools: BannerTools = avatarTools): Promise<File> {
  if (file.size <= SMALL_ENOUGH_BYTES || file.size > IMAGE_MAX_BYTES) return file;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = pictureKind(bytes);
  if (!kind || isAnimated(bytes)) return file;
  try {
    const picture = await tools.read(file);
    try {
      const scale = Math.min(1, AVATAR_STORED_SIDE / Math.min(picture.width, picture.height));
      const width = Math.round(picture.width * scale), height = Math.round(picture.height * scale);
      const { context, encode } = tools.canvas(width, height);
      if (!context) return file;
      context.imageSmoothingQuality = "high";
      context.drawImage(picture, 0, 0, width, height);
      let blob = await encode("image/webp", QUALITY);
      // Safari writes PNG when asked for WebP.
      if (blob?.type !== "image/webp" && kind === "image/jpeg") blob = await encode("image/jpeg", QUALITY);
      if (!blob || blob.size >= file.size) return file;
      return new File([blob], file.name, { type: blob.type });
    } finally {
      picture.close?.();
    }
  } catch {
    return file;
  }
}

/** The stored picture's avatar address, or null for a file that is no usable picture. */
export async function uploadAvatarPicture(file: File): Promise<string | null> {
  const saved = await imageAttachmentFromFile(await avatarPicture(file));
  return saved ? botAvatarUrlFromStoredPath(saved.path) : null;
}
