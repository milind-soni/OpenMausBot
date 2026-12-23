import type { CdpSession } from "../cdp/connection.ts";

export async function configureScreencast(session: CdpSession, running: boolean, options: { quality: number; maxWidth: number; maxHeight: number }, scale: number): Promise<boolean> {
  const { quality, maxWidth, maxHeight } = options;
  const cast = {
    format: "jpeg",
    quality: scale < 1 ? Math.min(quality, 50) : quality,
    maxWidth: Math.max(1, Math.round(maxWidth * scale)),
    maxHeight: Math.max(1, Math.round(maxHeight * scale)),
  };
  // Chromium can reconfigure in place, but some builds reject a second start on an active screencast.
  if (running) {
    try { await session.send("Page.startScreencast", cast); return true; } catch {}
  }
  await session.send("Page.stopScreencast").catch(() => {});
  return session.send("Page.startScreencast", cast).then(() => true, () => false);
}
