import { z } from "zod";

import {
  AVATAR_ZOOM_MAX,
  AVATAR_ZOOM_MIN,
  BOT_AVATAR_CROPS,
  botAvatarCropSchema,
  botAvatarUrlSchema,
  mascotBodyColorSchema,
  mascotFaceColorSchema,
  mascotMaterialSchema,
  MASCOT_MATERIALS,
} from "../shared/bot-avatar.ts";
import { BOT_PROFILE_LIMITS, fitsOnOneLine } from "../shared/bot-profile.ts";
import { REPLY_STYLES } from "../shared/reply-style.ts";
import { BOT_BODY_IDS, botBodySchema } from "../shared/bot-body.ts";
import { WINKFOLD_BODY_WORDS, isWinkfoldBody } from "../shared/winkfold-bodies.ts";
import { VOICE_PLAYBACK_RATES, type VoicePlaybackRate } from "../shared/voice-playback.ts";
import type { BotStarter } from "../packages/phone-protocol/src/bot-starter.ts";

import type { BotRecord } from "./store.ts";

export { fitsOnOneLine } from "../shared/bot-profile.ts";

export const BOT_PROFILE_PATCH_FIELDS = [
  "name",
  "title",
  "description",
  "soul",
  "notifications",
  "avatarUrl",
  "avatarCrop",
  "avatarZoom",
  "avatarFocusX",
  "avatarFocusY",
  "mascotBody",
  "mascotFaceColor",
  "mascotBodyColor",
  "mascotMaterial",
  "voice",
  "voicePlaybackRate",
  "speakReplies",
  "replyStyle",
  "starters",
] as const;

/** A card the bot's owner wrote for its new-chat screen. A title and a hint are each one line of the card; `start` goes into the message box as written, lines and all. */
export const botStarterSchema = z.object({
  title: z.string({ error: "a starter's title must be a string" }).trim().min(1, { error: "a starter needs a title" })
    .max(BOT_PROFILE_LIMITS.starterTitle, { error: `a starter's title must be at most ${BOT_PROFILE_LIMITS.starterTitle} characters` })
    .refine(fitsOnOneLine, { error: "a starter's title must fit on one line" }),
  hint: z.string({ error: "a starter's hint must be a string" }).trim()
    .max(BOT_PROFILE_LIMITS.starterHint, { error: `a starter's hint must be at most ${BOT_PROFILE_LIMITS.starterHint} characters` })
    .refine(fitsOnOneLine, { error: "a starter's hint must fit on one line" }).optional(),
  start: z.string({ error: "a starter's start must be a string" }).trim().min(1, { error: "a starter needs a start" })
    .max(BOT_PROFILE_LIMITS.starterStart, { error: `a starter's start must be at most ${BOT_PROFILE_LIMITS.starterStart} characters` }),
}).strict().transform(({ hint, ...starter }): BotStarter => (hint ? { ...starter, hint } : starter));

export const profilePatchSchema = z.object({
  name: z
    .string({ error: "name must be a string" })
    .max(BOT_PROFILE_LIMITS.name, { error: "name must be at most 100 characters" })
    .refine((value) => Boolean(value.trim()), { error: "name must not be empty" })
    .refine(fitsOnOneLine, { error: "name must fit on one line" })
    .optional(),
  title: z
    .string({ error: "title must be a string" })
    .max(BOT_PROFILE_LIMITS.title, { error: "title must be at most 200 characters" })
    .refine(fitsOnOneLine, { error: "title must fit on one line" })
    .optional(),
  description: z
    .string({ error: "description must be a string" })
    .max(BOT_PROFILE_LIMITS.description, { error: "description must be at most 4000 characters" })
    .optional(),
  soul: z
    .string({ error: "soul must be a string" })
    .refine((value) => Buffer.byteLength(value, "utf8") <= BOT_PROFILE_LIMITS.soul, {
      error: "standing instructions must be at most 24000 bytes",
    })
    .optional(),
  notifications: z.boolean({ error: "notifications must be true or false" }).optional(),
  avatarUrl: z
    .union([botAvatarUrlSchema, z.literal(""), z.null()], {
      error: "avatarUrl must be a stored PNG, JPEG, GIF, or WebP attachment",
    })
    .optional(),
  avatarCrop: botAvatarCropSchema.optional(),
  avatarZoom: z.number({ error: "avatarZoom must be a number from 1 to 3" }).finite().min(AVATAR_ZOOM_MIN).max(AVATAR_ZOOM_MAX).optional(),
  avatarFocusX: z.number({ error: "avatarFocusX must be a number from 0 to 1" }).finite().min(0).max(1).optional(),
  avatarFocusY: z.number({ error: "avatarFocusY must be a number from 0 to 1" }).finite().min(0).max(1).optional(),
  mascotBody: botBodySchema.optional(),
  mascotFaceColor: mascotFaceColorSchema.nullable().optional(),
  mascotBodyColor: mascotBodyColorSchema.nullable().optional(),
  mascotMaterial: mascotMaterialSchema.nullable().optional(),
  voice: z
    .string({ error: "voice must be a string" })
    .max(BOT_PROFILE_LIMITS.voice, { error: "voice must be at most 200 characters" })
    .optional(),
  voicePlaybackRate: z.union([z.number().refine((value): value is VoicePlaybackRate => VOICE_PLAYBACK_RATES.includes(value as VoicePlaybackRate)), z.null()]).optional(),
  speakReplies: z.boolean({ error: "speakReplies must be true or false" }).optional(),
  replyStyle: z.enum(REPLY_STYLES, { error: "replyStyle must be default or conversational" }).optional(),
  starters: z.array(botStarterSchema, { error: "starters must be a list of cards" })
    .max(BOT_PROFILE_LIMITS.starters, { error: `a bot brings at most ${BOT_PROFILE_LIMITS.starters} cards` }).nullable().optional(),
});

export type BotProfilePatchInput = z.input<typeof profilePatchSchema>;

export type BotProfilePatch = Partial<
  Pick<
    BotRecord,
    | "name"
    | "title"
    | "description"
    | "soul"
    | "notifications"
    | "avatarUrl"
    | "avatarCrop"
    | "avatarZoom"
    | "avatarFocusX"
    | "avatarFocusY"
    | "mascotBody"
    | "mascotFaceColor"
    | "mascotBodyColor"
    | "mascotMaterial"
    | "voice"
    | "voicePlaybackRate"
    | "speakReplies"
    | "replyStyle"
    | "starters"
  >
>;

export type BotProfilePatchResult =
  | { ok: true; patch: BotProfilePatch }
  | { ok: false; error: string };

/** Paired clients use strict=true, so a future bot field never silently becomes remotely writable. A cleared avatarUrl, voicePlaybackRate or
 * starters is `undefined` here (persistence omits it); a cleared avatar goes to clients as null, so Codable and object-spread clients both clear it. */
export function parseBotProfilePatch(input: BotProfilePatchInput, strict = false): BotProfilePatchResult {
  const parsed = (strict ? profilePatchSchema.strict() : profilePatchSchema).safeParse(input);
  if (!parsed.success) {
    const unsupported = parsed.error.issues.find((issue) => issue.code === "unrecognized_keys" && issue.path.length === 0);
    if (unsupported?.code === "unrecognized_keys") {
      return { ok: false, error: `unsupported profile field: ${unsupported.keys[0] ?? "unknown"}` };
    }
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "avatarCrop") {
      const options = `${BOT_AVATAR_CROPS.slice(0, -1).join(", ")}, or ${BOT_AVATAR_CROPS.at(-1)}`;
      return { ok: false, error: `avatarCrop must be ${options}` };
    }
    if (issue?.path[0] === "mascotBody") {
      const named = BOT_BODY_IDS.filter((id) => !isWinkfoldBody(id));
      return { ok: false, error: `mascotBody must be ${named.join(", ")}, or a Winkfold body ${WINKFOLD_BODY_WORDS}` };
    }
    if (issue?.path[0] === "mascotFaceColor") {
      return { ok: false, error: "mascotFaceColor must be white, black, or null" };
    }
    if (issue?.path[0] === "mascotBodyColor") {
      return { ok: false, error: "mascotBodyColor must be a #rrggbb hex colour or null" };
    }
    if (issue?.path[0] === "mascotMaterial") {
      return { ok: false, error: `mascotMaterial must be ${MASCOT_MATERIALS.join(", ")}, or null` };
    }
    return { ok: false, error: issue?.message ?? "invalid profile patch" };
  }

  const { avatarUrl, voicePlaybackRate, starters, ...fields } = parsed.data;
  const patch: BotProfilePatch = fields;
  if (avatarUrl !== undefined) patch.avatarUrl = avatarUrl || undefined;
  if (voicePlaybackRate !== undefined) patch.voicePlaybackRate = voicePlaybackRate ?? undefined;
  if (starters !== undefined) patch.starters = starters?.length ? starters : undefined;
  return { ok: true, patch };
}
