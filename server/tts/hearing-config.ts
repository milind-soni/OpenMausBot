import { z } from "zod";

const NOWHERE = "nowhere";

/** How the person is heard. hearWith "elevenlabs": dictation and Take turns go to Scribe with their own ElevenLabs
 * key on every computer; "openaiCompat": goes to sttBaseUrl (/v1/audio/transcriptions) with optional sttModel and
 * write-only sttKey (bound to sttBaseUrl's origin via sttKeyFor); "device": opts out of overrides and URL fallback.
 * hearLanguage: ISO 639 code; "" or absent lets the server detect it. */
export const hearingConfigShape = {
  hearWith: z.enum(["device", "elevenlabs", "openaiCompat"]).optional(),
  hearLanguage: z.union([z.literal(""), z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/)]).optional(),
  sttBaseUrl: z.string().trim().max(2048)
    .refine((value) => !value || /^https?:\/\//i.test(value), "the speech-to-text server address must start with http:// or https://").optional(),
  sttModel: z.string().trim().max(200).optional(),
  sttKey: z.string().trim().optional(),
  // Derived from the bounded URL. IDNA serialization can expand the hostname.
  sttKeyFor: z.string().max(65536).optional(),
};

export interface SttKeyFields {
  sttBaseUrl?: string;
  sttKey?: string;
  sttKeyFor?: string;
}

export function sttKeyOrigin(baseUrl: string | undefined): string | null {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The saved STT key, only while audio still goes to the origin it was saved for. */
export function usableSttKey(tts: SttKeyFields | undefined): string | undefined {
  const key = tts?.sttKey?.trim();
  const origin = sttKeyOrigin(tts?.sttBaseUrl);
  if (!key || !origin) return undefined;
  if (tts?.sttKeyFor === NOWHERE) return undefined;
  if (tts?.sttKeyFor !== undefined && tts.sttKeyFor !== origin) return undefined;
  return key;
}

/** Binds a saved STT key to the target server origin and invalidates any previous key when the origin changes
 * without a replacement key. "nowhere" keeps a stale desktop-store env copy unusable across restarts. */
export function sttSavePatch<T extends SttKeyFields>(current: SttKeyFields | undefined, patch: T): T {
  const { sttKeyFor: _fromRequest, ...asked } = patch;
  const nextUrl = asked.sttBaseUrl !== undefined ? asked.sttBaseUrl : current?.sttBaseUrl;
  const nextOrigin = sttKeyOrigin(nextUrl);
  if (asked.sttKey?.trim()) {
    if (!nextOrigin) throw Object.assign(new Error("Set a speech-to-text server address before saving an API key."), { status: 400 });
    return { ...asked, sttKeyFor: nextOrigin } as T;
  }
  if (asked.sttKey !== undefined) return { ...asked, sttKey: "", sttKeyFor: NOWHERE } as T;
  const previousOrigin = sttKeyOrigin(current?.sttBaseUrl);
  if (asked.sttBaseUrl !== undefined && previousOrigin !== null && nextOrigin !== previousOrigin) {
    return { ...asked, sttKey: "", sttKeyFor: NOWHERE } as T;
  }
  return asked as T;
}
