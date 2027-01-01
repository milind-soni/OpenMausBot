// `browserEngine` in config.json.
import { z } from "zod";

import { browserEgressConfigSchema, type BrowserEgressConfig } from "./egress/policy.ts";

const CDP_PORT = /^[0-9]{1,5}$/;
const CDP_URL = /^(https?|wss?):\/\/\S+$/i;

/** agent-browser's `--cdp` takes a bare port or an http(s)/ws(s) DevTools URL. */
export function isValidCdpTarget(value: unknown): value is string {
  if (typeof value !== "string" || value === "") return false;
  if (CDP_PORT.test(value)) {
    const port = Number(value);
    return port >= 1 && port <= 65535;
  }
  return CDP_URL.test(value);
}

const LEGACY_BROWSER_PROFILE_ID = /^[A-Za-z0-9_-]{1,40}$/;
const BROWSER_PROFILE_ID = /^[a-z0-9_-]{1,40}$/;

/** A named browser session whose id selects a durable Electron partition. */
export const browserProfileSchema = z.object({
  // Lowercase only: Chromium partition directories collide on case-insensitive filesystems.
  id: z.string().regex(BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved"),
  name: z.string().trim().min(1).max(40),
  /** "chrome" uses the person's own running Chrome (My Chrome); "mausbot" uses it through MausBot's browser link, where
   * this place lends it (My Chrome (MausBot)). */
  browser: z.enum(["chrome", "mausbot"]).optional(),
}).strict();

export const legacyBrowserProfileSchema = browserProfileSchema.extend({
  id: z.string().regex(LEGACY_BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved"),
  partitionId: z.string().regex(LEGACY_BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved").optional(),
  /** DevTools endpoint set only in config.json. It may contain a credential. */
  cdpUrl: z.string().trim().max(2048).refine((value) => isValidCdpTarget(value) && (CDP_PORT.test(value) || URL.canParse(value)),
    { message: "Enter a CDP port (1-65535) or an http(s)/ws(s) URL" }).optional(),
}).refine((profile) => profile.cdpUrl === undefined || profile.browser === "chrome", {
  path: ["cdpUrl"], message: "A CDP address requires a My Chrome profile",
});

export type BrowserProfile = z.output<typeof legacyBrowserProfileSchema>;

export type BrowserEngineKind = "agent-browser" | "chrome";

/** "auto" is the Chrome OpenMausBot finds or downloads. */
export type BotBrowser = "auto" | "brave";

/** Hardware GPU acceleration for the new Chrome engine on Linux (containers and servers). */
export type BrowserGpuMode = "off" | "auto" | "vulkan" | "gl";

/** `attachCdpUrl`: a running Chrome that My Chrome profiles attach to. Config only, never env: the ambient environment must not redirect a bot's browser. */
export const browserEngineConfigSchema = z.object({
  attachCdpUrl: z.string().trim().max(2048).refine((value) => value === "" || isValidCdpTarget(value),
    { message: "browserEngine.attachCdpUrl must be a CDP port (1-65535) or an http(s)/ws(s) URL" }).optional(),
  idleTimeoutMinutes: z.number().int().min(0).max(60).optional(), // an unused browser closes after this in minutes (0 keeps it open; 10 when unset, 3 on MausBot Cloud)
  egress: browserEgressConfigSchema.optional(),
  /** "chrome" runs the bots' browsers on OpenMausBot's own Chrome driver, an early test; agent-browser is the default. */
  engine: z.enum(["agent-browser", "chrome"]).optional(),
  /** The browser either engine starts for bots: "brave" is the Brave installed where the server runs, and each bot has
   * a profile of its own in it. Without Brave there, bots stay on "auto", the default. */
  browser: z.enum(["auto", "brave"]).optional(),
  /** "pane" shows the Chrome engine's browser on the desktop app as a real page the person uses directly, an early test; streamed when unset. */
  surface: z.enum(["stream", "pane"]).optional(),
  /** On a Linux server with Xvnc, the new engine's Chrome runs with its window on a private display that the browser panel
   * shows and a person drives as a remote desktop. Off by default. */
  cloudDisplay: z.boolean().optional(),
  /** The user agent the desktop pane presents: Electron's own ("native", the default) or without its Electron token ("cleaned"). */
  paneIdentity: z.enum(["native", "cleaned"]).optional(),
  /** Opt-in GPU acceleration for the new Chrome engine on Linux (e.g. a Docker container with /dev/dri or NVIDIA passthrough). */
  gpu: z.enum(["off", "auto", "vulkan", "gl"]).optional(),
});

export const browserEnginePatchSchema = browserEngineConfigSchema.extend({
  idleTimeoutMinutes: browserEngineConfigSchema.shape.idleTimeoutMinutes.nullable(),
  gpu: browserEngineConfigSchema.shape.gpu.nullable(),
});

export interface BrowserEngineConfig {
  attachCdpUrl?: string;
  idleTimeoutMinutes?: number;
  egress?: BrowserEgressConfig;
  engine?: BrowserEngineKind;
  browser?: BotBrowser;
  surface?: "stream" | "pane";
  cloudDisplay?: boolean;
  paneIdentity?: "native" | "cleaned";
  gpu?: BrowserGpuMode;
}

export function browserEngineKind(cfg: { browserEngine?: BrowserEngineConfig }): BrowserEngineKind {
  return cfg.browserEngine?.engine === "chrome" ? "chrome" : "agent-browser";
}

/** OMB_BOT_BROWSER is the default until someone chooses in Settings, as a server image built with Brave sets it. */
export function botBrowser(cfg: { browserEngine?: BrowserEngineConfig }, env: NodeJS.ProcessEnv = process.env): BotBrowser {
  return cfg.browserEngine?.browser ?? (env.OMB_BOT_BROWSER?.trim() === "brave" ? "brave" : "auto");
}

/** Hardware GPU acceleration for the new Chrome engine on Linux: config wins over OMB_BROWSER_GPU, off by default. */
export function browserGpuMode(cfg: { browserEngine?: BrowserEngineConfig }, env: NodeJS.ProcessEnv = process.env): BrowserGpuMode {
  if (cfg.browserEngine?.gpu !== undefined) return cfg.browserEngine.gpu;
  const raw = env.OMB_BROWSER_GPU?.trim().toLowerCase() ?? "";
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on" || raw === "auto") return "auto";
  if (raw === "vulkan") return "vulkan";
  if (raw === "gl" || raw === "egl" || raw === "vaapi") return "gl";
  return "off";
}

/** The desktop pane needs the Chrome engine too: it is that engine's browser, shown natively. */
export function browserPaneWanted(cfg: { browserEngine?: BrowserEngineConfig }): boolean {
  return browserEngineKind(cfg) === "chrome" && cfg.browserEngine?.surface === "pane";
}

/** The bots' browsers should run on a display a person sees: asked for in config, on the new engine, on a server. */
export function cloudDisplayWanted(cfg: { browserEngine?: BrowserEngineConfig }, host: "desktop" | "server" | "container", platform: NodeJS.Platform = process.platform): boolean {
  return cfg.browserEngine?.cloudDisplay === true && browserEngineKind(cfg) === "chrome" && host !== "desktop" && platform === "linux";
}
