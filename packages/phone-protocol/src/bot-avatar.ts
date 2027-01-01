import { z } from "zod";

export const MASCOT_FACE_COLORS = ["white", "black"] as const;
export const mascotFaceColorSchema = z.enum(MASCOT_FACE_COLORS);
export type MascotFaceColor = z.infer<typeof mascotFaceColorSchema>;

/** The finish of an engine-drawn avatar body (the shapes and Open Bot Avatar objects): Open Bot Avatar's fluffy fur, or the same surface lit as matte clay or polished metal; absent or null is flat. */
export const MASCOT_MATERIALS = ["fluffy", "matte", "metallic"] as const;
export const mascotMaterialSchema = z.enum(MASCOT_MATERIALS);
export type MascotMaterial = z.infer<typeof mascotMaterialSchema>;

/** A custom avatar body tint, stored as lowercase `#rrggbb`. */
export const mascotBodyColorSchema = z
  .string()
  .regex(/^#[0-9a-f]{6}$/i, "must be a #rrggbb hex colour")
  .transform((value) => value.toLowerCase());

export function mascotFaceInk(value: unknown): string | undefined {
  const color = mascotFaceColorSchema.safeParse(value).data;
  return color === "white" ? "#ffffff" : color === "black" ? "#000000" : undefined;
}

/**
 * `mascot` draws the animated mascot body, filled with the bot's colour
 * gradient. `circle`, `rounded`, and `square` crop the bot's own image
 * instead, shown as it is, with no mascot at all.
 */
export const BOT_AVATAR_CROPS = ["mascot", "circle", "rounded", "square"] as const;
export const botAvatarCropSchema = z.enum(BOT_AVATAR_CROPS);
export type BotAvatarCrop = z.infer<typeof botAvatarCropSchema>;

/** CSS radius for a profile crop. Mascot is drawn, not photo-cropped, so it is not clipped. */
export function avatarCropRadius(crop: BotAvatarCrop): string {
  if (crop === "circle") return "50%";
  if (crop === "rounded") return "22%";
  return "0";
}

/** 1 shows the picture with object-fit cover. Larger values zoom in. */
export const AVATAR_ZOOM_MIN = 1;
export const AVATAR_ZOOM_MAX = 3;
/** The point of the picture kept in the middle of the crop, from 0 to 1. */
export const AVATAR_FOCUS_CENTER = 0.5;

export function clampAvatarZoom(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed)) return AVATAR_ZOOM_MIN;
  const clamped = Math.min(AVATAR_ZOOM_MAX, Math.max(AVATAR_ZOOM_MIN, parsed));
  return Math.round(clamped * 100) / 100;
}

export function clampAvatarFocus(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed)) return AVATAR_FOCUS_CENTER;
  const clamped = Math.min(1, Math.max(0, parsed));
  return Math.round(clamped * 1000) / 1000;
}

/**
 * Custom avatars are deliberately limited to this app's attachment server.
 * Besides making persisted profiles portable across desktop/browser clients,
 * this prevents a bot profile from becoming an external tracking pixel or a
 * script-capable SVG.
 */
export const botAvatarUrlSchema = z
  .string()
  .regex(
    /^\/api\/attachments\/[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)$/,
    "must be a stored PNG, JPEG, GIF, or WebP attachment",
  );

export const AVATAR_PICTURE_MAX_BYTES = 256 * 1024;
const AVATAR_PICTURE_MAX_DATA_URL_LENGTH = 23 + Math.ceil(AVATAR_PICTURE_MAX_BYTES / 3) * 4;

/**
 * Display-only bounded raster data URL copied by the desktop shell from a bot's owning place.
 * Never accepted as a stored profile `avatarUrl`.
 */
export const botAvatarPictureSchema = z
  .string()
  .max(AVATAR_PICTURE_MAX_DATA_URL_LENGTH)
  .regex(
    /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
    "must be a bounded PNG, JPEG, GIF, or WebP data URL",
  )
  .refine((value) => {
    const data = value.slice(value.indexOf(",") + 1);
    if (data.length % 4 !== 0) return false;
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    return (data.length * 3) / 4 - padding <= AVATAR_PICTURE_MAX_BYTES;
  }, "avatar picture exceeds size limit");

export function botAvatarUrlFromStoredPath(path: string): string | null {
  const name = path.replaceAll("\\", "/").split("/").pop();
  if (!name) return null;
  const url = `/api/attachments/${name}`;
  return botAvatarUrlSchema.safeParse(url).success ? url : null;
}

/** Runtime-safe defaults for untrusted persisted/SSE profile data. */
export interface BotAvatarProfileInput {
  avatarUrl?: unknown;
  avatarCrop?: unknown;
}

export interface BotAvatarProfile {
  avatarUrl?: string;
  avatarCrop: BotAvatarCrop;
}

export function botAvatarProfile(value: BotAvatarProfileInput): BotAvatarProfile {
  const profile: BotAvatarProfile = {
    avatarCrop: botAvatarCropSchema.safeParse(value.avatarCrop).data ?? "mascot",
  };
  const url = botAvatarUrlSchema.safeParse(value.avatarUrl);
  if (url.success) profile.avatarUrl = url.data;
  return profile;
}
