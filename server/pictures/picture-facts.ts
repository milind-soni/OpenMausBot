import { inflateSync } from "node:zlib";

/** What a small copy must carry over from a picture's own file for a browser to show both alike. */
export interface PictureFacts {
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
  /** The EXIF orientation, 1 to 8. */
  orientation: number;
  /** The ICC colour profile, for an RGB picture that has one. */
  profile: Buffer | null;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PROFILE_MAX_BYTES = 1024 * 1024;
const ICC_TAG = "ICC_PROFILE\0";
const SRGB_GAMMA = 45_455;

function exifOrientation(tiff: Buffer): number {
  const little = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const directory = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let entry = directory + 2, left = u16(directory); left > 0; left -= 1, entry += 12) {
    if (u16(entry) !== 0x0112) continue;
    const value = u16(entry + 8);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

const rgbProfile = (profile: Buffer): boolean => profile.length >= 128 && profile.toString("latin1", 16, 20) === "RGB ";

function jpegFacts(bytes: Buffer): PictureFacts | null {
  let size: { width: number; height: number } | null = null;
  let orientation = 1;
  const profileParts = new Map<number, Buffer>();
  let profileCount = 0;
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xda) break;
    const body = bytes.subarray(at + 4, at + 2 + bytes.readUInt16BE(at + 2));
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      if (marker > 0xc2 || body[0] !== 8 || (body[5] !== 1 && body[5] !== 3)) return null;
      size = { height: body.readUInt16BE(1), width: body.readUInt16BE(3) };
    } else if (marker === 0xe1 && body.toString("latin1", 0, 6) === "Exif\0\0") {
      orientation = exifOrientation(body.subarray(6));
    } else if (marker === 0xe2 && body.toString("latin1", 0, 12) === ICC_TAG) {
      profileParts.set(body[12]!, body.subarray(14));
      profileCount = body[13]!;
    } else if (marker === 0xee && body.toString("latin1", 0, 5) === "Adobe" && body[11] === 0) {
      return null; // An RGB-coded JPEG: decoders disagree on its colours.
    }
    at += 4 + body.length;
  }
  if (!size) return null;
  const parts = Array.from({ length: profileCount }, (_, index) => profileParts.get(index + 1));
  if (parts.some((part) => !part)) return null;
  const profile = parts.length ? Buffer.concat(parts as Buffer[]) : null;
  if (profile && !rgbProfile(profile)) return null;
  return { mime: "image/jpeg", ...size, orientation, profile };
}

function pngFacts(bytes: Buffer): PictureFacts | null {
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (bytes[24]! > 8) return null;
  let orientation = 1;
  let profile: Buffer | null = null;
  let srgb = false, gamma = SRGB_GAMMA;
  for (let at = 8; at + 12 <= bytes.length;) {
    const name = bytes.toString("latin1", at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at));
    if (name === "acTL" || name === "cICP" || name === "tRNS") return null;
    if (name === "eXIf") orientation = exifOrientation(body);
    else if (name === "sRGB") srgb = true;
    else if (name === "gAMA") gamma = body.readUInt32BE(0);
    else if (name === "iCCP" && profile) return null;
    else if (name === "iCCP") profile = inflateSync(body.subarray(body.indexOf(0) + 2), { maxOutputLength: PROFILE_MAX_BYTES });
    at += 12 + body.length;
  }
  if (profile ? !rgbProfile(profile) : !srgb && gamma !== SRGB_GAMMA) return null;
  return { mime: "image/png", width, height, orientation, profile };
}

export const isPngOrJpeg = (bytes: Buffer): boolean => bytes.subarray(0, 8).equals(PNG_SIGNATURE) || (bytes[0] === 0xff && bytes[1] === 0xd8);

/** Null for anything a small JPEG could not show the same way: another format, an animation, 16-bit, CMYK or HDR
 * colour, a damaged header. */
export function pictureFacts(bytes: Buffer): PictureFacts | null {
  try {
    if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return pngFacts(bytes);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegFacts(bytes);
  } catch {
    return null;
  }
  return null;
}
