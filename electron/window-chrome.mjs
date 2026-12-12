/** On Windows titleBarStyle "hidden" without titleBarOverlay removes the caption buttons too, so the renderer draws them:
 * the WCO overlay API cannot style hover. */
/** The canvas colour a window paints before the renderer loads: the light or dark theme's, so neither flashes the other. */
export function windowBackground(prefersDark) {
  return prefersDark ? "#121212" : "#fcfcfc";
}

/** The height of the top bar a page of this release draws in the window's frame. A page of an older release draws one
 * 28px tall and doesn't say its height. */
export const FRAME_BAR_HEIGHT = 40;
const OLDER_FRAME_BAR_HEIGHT = 28;

/** macOS: where the traffic lights (14px tall) sit, 12px in and centred in a top bar of this height. */
export function lightsInBar(height) {
  const bar = Number.isFinite(height) ? Math.max(OLDER_FRAME_BAR_HEIGHT, Math.min(FRAME_BAR_HEIGHT, height)) : OLDER_FRAME_BAR_HEIGHT;
  return { x: 12, y: Math.round((bar - 14) / 2) };
}

/** macOS: the traffic lights in the frame's top bar, while the page beside the rail draws that frame; where an older page
 * made room for them otherwise. The window opens with them in this release's bar, and main moves them as each page says
 * (chrome-rail.mjs). */
export const TRAFFIC_LIGHTS = { framed: lightsInBar(FRAME_BAR_HEIGHT), unframed: { x: 16, y: 16 } };

/** `frame`: the window draws its own frame (the person may turn it off): on macOS the traffic lights open where it puts
 * them, and on Windows the app draws its caption buttons, or else the system's own title bar comes back. */
export function windowChromeOptions(platform, frame = true) {
  if (platform === "darwin") {
    return { titleBarStyle: "hiddenInset", trafficLightPosition: frame ? TRAFFIC_LIGHTS.framed : TRAFFIC_LIGHTS.unframed };
  }
  if (platform === "win32") {
    return frame ? { titleBarStyle: "hidden" } : {};
  }
  return {};
}
