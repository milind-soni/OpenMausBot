/** Device shape on Settings → Devices for a signed-in session (`GET /api/auth/sessions`). */
export type SessionDeviceKind = "phone" | "laptop" | "desktop";

/** Client OS at pairing time; from the companion or cloud sign-in body when present. */
export type SessionClientPlatform = "ios" | "android" | "darwin" | "win32" | "linux";

const PLATFORMS = new Set<SessionClientPlatform>(["ios", "android", "darwin", "win32", "linux"]);

export function normalizeClientPlatform(value: unknown): SessionClientPlatform | undefined {
  return typeof value === "string" && PLATFORMS.has(value as SessionClientPlatform) ? (value as SessionClientPlatform) : undefined;
}

const PHONE_LABEL = /\b(iphone|ipad|android|pixel|galaxy|phone|xiaomi|redmi|poco|oneplus|oppo|vivo|huawei|honor|motorola|moto|realme|nokia|xperia|fairphone|zenfone)\b/i;
const MINI_LABEL = /\b(mac ?mini|mac studio|imac|desktop|nuc)\b/i;
/** Build.MODEL when the maker left the brand out: Xiaomi 22081212UG, Samsung SM-S918B. */
const ANDROID_MODEL = /^(?:SM-[A-Z]\d{3,}[A-Z0-9]*|CPH\d{4}|RMX\d{4}|XT\d{4}|2\d{6,8}[A-Z]{1,3}|M\d{4}[A-Z0-9]{2,8})$/i;

/** Fallback when the session record has no stored `deviceKind`. */
export function kindFromLabel(label: string): SessionDeviceKind {
  if (PHONE_LABEL.test(label) || ANDROID_MODEL.test(label.trim())) return "phone";
  return MINI_LABEL.test(label) ? "desktop" : "laptop";
}

export function deviceKindFromUserAgent(userAgent: string | undefined): SessionDeviceKind | undefined {
  const ua = userAgent ?? "";
  if (!ua) return undefined;
  if (/iPhone|iPad|Android/i.test(ua)) return "phone";
  if (/Windows|Linux|CrOS/.test(ua)) return "laptop";
  if (/Mac OS X/.test(ua)) return "laptop";
  return undefined;
}

export function resolveSessionDeviceKind(
  stored: SessionDeviceKind | undefined,
  label: string,
): SessionDeviceKind {
  return stored ?? kindFromLabel(label);
}

export function inferSessionDeviceKind(input: {
  browser?: boolean;
  userAgent?: string;
  platform?: SessionClientPlatform;
  label: string;
  fallbackLabel?: string;
}): SessionDeviceKind {
  const platform = input.platform;
  if (platform === "ios" || platform === "android") return "phone";
  if (platform === "darwin" || platform === "win32" || platform === "linux") {
    const name = input.label.trim() || (input.fallbackLabel ?? "").trim();
    return platform === "darwin" && MINI_LABEL.test(name) ? "desktop" : "laptop";
  }

  if (input.browser) {
    return deviceKindFromUserAgent(input.userAgent) ?? kindFromLabel(input.fallbackLabel || input.label);
  }

  const ua = input.userAgent ?? "";
  if (/okhttp|Dalvik/i.test(ua)) return "phone";
  const fromUa = deviceKindFromUserAgent(input.userAgent);
  if (fromUa) return fromUa;

  return kindFromLabel(input.label.trim() || (input.fallbackLabel ?? ""));
}