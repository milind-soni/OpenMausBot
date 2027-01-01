const browserCapabilities: DesktopCapabilities = {
  host: {
    platform: "other",
    label: "Browser",
    session: "unknown",
    packaged: false,
  },
  windowChrome: "native",
  screenPreview: {
    available: false,
    interaction: "none",
    reasonCode: "desktop-app-required",
  },
  dictation: {
    available: false,
    engine: "none",
    onDevice: false,
    reasonCode: "desktop-app-required",
  },
  localComputer: {
    available: false,
    support: "unsupported",
    enabled: false,
    status: "unavailable",
    reasonCode: "desktop-app-required",
  },
};

let cached: DesktopCapabilities | null = null;
let cacheRevision = 0;

export function initialDesktopCapabilities(): DesktopCapabilities {
  const platform = typeof window === "undefined" ? undefined : window.ogb?.platform;
  if (!platform) return browserCapabilities;
  const isMac = platform === "darwin";
  const isWindows = platform === "win32";
  const isLinux = platform === "linux";
  const dictation: DesktopCapabilities["dictation"] = {
    available: isMac || isWindows || isLinux,
    engine: isMac ? "apple-speech" : isWindows ? "windows-speech" : isLinux ? "fish-audio" : "none",
    onDevice: isMac || isWindows,
  };
  if (!dictation.available) dictation.reasonCode = "unsupported-platform";
  return {
    ...browserCapabilities,
    host: {
      ...browserCapabilities.host,
      platform: isMac || isLinux || isWindows ? platform : "other",
      label: isMac ? "macOS" : isLinux ? "Linux" : isWindows ? "Windows" : "Desktop",
    },
    windowChrome: isMac ? "mac-inset" : isWindows ? "win-caption" : "native",
    windowFrameSupported: isMac || isWindows,
    dictation,
  };
}

function completeCapabilities(value: DesktopCapabilities | undefined): DesktopCapabilities {
  if (value?.host && value.windowChrome && value.screenPreview && value.dictation && value.localComputer) return value;
  const { host, windowChrome, screenPreview, dictation, localComputer } = value ?? {};
  const initial = initialDesktopCapabilities();
  return {
    ...value,
    host: host ?? initial.host,
    windowChrome: windowChrome ?? initial.windowChrome,
    screenPreview: screenPreview ?? browserCapabilities.screenPreview,
    dictation: dictation ?? browserCapabilities.dictation,
    localComputer: localComputer ?? browserCapabilities.localComputer,
  };
}

export async function loadDesktopCapabilities(): Promise<DesktopCapabilities> {
  if (cached) return cached;
  if (!window.ogb?.getCapabilities) return browserCapabilities;
  const revisionAtStart = cacheRevision;
  let loaded: DesktopCapabilities | undefined;
  try {
    loaded = await window.ogb.getCapabilities();
  } catch {
    loaded = undefined;
  }
  // An IPC push may have delivered newer readiness meanwhile; never let this older response replace it.
  if (cacheRevision !== revisionAtStart && cached) return cached;
  cached = completeCapabilities(loaded);
  return cached;
}

export function desktopCapabilitiesNow(): DesktopCapabilities {
  return cached ?? initialDesktopCapabilities();
}

export function cacheDesktopCapabilities(capabilities: DesktopCapabilities): DesktopCapabilities {
  cacheRevision += 1;
  cached = completeCapabilities(capabilities);
  return cached;
}

/** The desktop bridge that saves a switch with its approval reset to Ask. A paired desktop has none: its own app runs no
 * server behind that bridge, so the host takes the switch over HTTP. */
export function askResetBridge() {
  return typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.approvals;
}
