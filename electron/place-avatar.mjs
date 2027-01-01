const AVATAR_URL = /^\/api\/attachments\/[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)$/;
const AVATAR_CROPS = new Set(["circle", "rounded", "square"]);
export const AVATAR_PICTURE_MAX_BYTES = 256 * 1024;

const clampNumber = (value, min, max, fallback, scale) => (typeof value === "number" && Number.isFinite(value)
  ? Math.round(Math.min(max, Math.max(min, value)) * scale) / scale
  : fallback);

/** The framing and source attachment path for a bot showing a custom photo, or null when it draws its mascot. */
export function botAvatarSource(bot) {
  if (!bot || typeof bot !== "object" || Array.isArray(bot) || typeof bot.avatarUrl !== "string" || !AVATAR_URL.test(bot.avatarUrl)) return null;
  if (!AVATAR_CROPS.has(bot.avatarCrop)) return null;
  return {
    avatarUrl: bot.avatarUrl,
    avatarCrop: bot.avatarCrop,
    avatarZoom: clampNumber(bot.avatarZoom, 1, 3, 1, 100),
    avatarFocusX: clampNumber(bot.avatarFocusX, 0, 1, 0.5, 1000),
    avatarFocusY: clampNumber(bot.avatarFocusY, 0, 1, 0.5, 1000),
  };
}

export function rasterMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

export async function readBoundedBytes(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel?.(); return null; }
  if (typeof response.body?.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) { await reader.cancel?.(); return null; }
        chunks.push(value);
      }
    } catch { return null; }
    return Buffer.concat(chunks, total);
  }
  if (typeof response.arrayBuffer !== "function") return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  return bytes.byteLength > maxBytes ? null : bytes;
}
