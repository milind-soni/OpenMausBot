import { z } from "zod";

/** How the person is heard. hearWith "elevenlabs": dictation and Take turns go to Scribe with their own ElevenLabs
 * key on every computer; "openaiCompat": goes to sttBaseUrl (/v1/audio/transcriptions) with optional sttModel and
 * write-only sttKey. hearLanguage: ISO 639 code; "" or absent lets the server detect it. */
export const hearingConfigShape = {
  hearWith: z.enum(["device", "elevenlabs", "openaiCompat"]).optional(),
  hearLanguage: z.union([z.literal(""), z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/)]).optional(),
  sttBaseUrl: z.string().trim().max(2048)
    .refine((value) => !value || /^https?:\/\//i.test(value), "the speech-to-text server address must start with http:// or https://").optional(),
  sttModel: z.string().trim().max(200).optional(),
  sttKey: z.string().trim().optional(),
};
