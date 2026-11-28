export function websiteUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || !host.includes(".") ||
        /^[\d.]+$/.test(host) || host.startsWith("[") ||
        /(?:^|\.)(?:localhost|local|internal|home|lan)$/.test(host)) return null;
    return url.href;
  } catch {
    return null;
  }
}
