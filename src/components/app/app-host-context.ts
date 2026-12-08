// Style variables are read resolved from the live document, so every skin maps without a table per skin: a
// frame cannot see this document's custom properties.
import { appVersion } from "@/lib/app-links";
import { readColorScheme, type ColorScheme } from "@/lib/color-scheme";
import { activeLocale } from "@/lib/i18n";
import type { AppHostContext } from "../../../shared/app-frame/bridge";
import { APP_ON_CHAT_VARIABLES, APP_THEME_VARIABLES, resolveThemeVariables } from "../../../shared/app-frame/theme-variables";

/** A variable whose token this document does not define is left out, so the View's own default applies. */
export function appStyleVariables(
  root: Element | null = typeof document === "undefined" ? null : document.documentElement,
  table: ReadonlyArray<readonly [string, string]> = APP_THEME_VARIABLES,
): Record<string, string> {
  const style = root && typeof getComputedStyle === "function" ? getComputedStyle(root) : null;
  return resolveThemeVariables((token) => style?.getPropertyValue(token) ?? "", table);
}

export function appMaxHeight(): number {
  const viewport = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 1_000;
  return Math.max(48, Math.round(Math.min(720, viewport * 0.7)));
}

function matches(query: string): boolean {
  try { return typeof matchMedia === "function" && matchMedia(query).matches; } catch { return false; }
}

/** "desktop" in the Electron app, "web" in a browser reaching a server remotely. */
export function appPlatform(): "desktop" | "web" {
  return typeof window !== "undefined" && window.ogb ? "desktop" : "web";
}

export function appThemeContext(scheme: ColorScheme = readColorScheme(), onChat = false): Pick<AppHostContext, "theme" | "styles"> {
  const variables = appStyleVariables();
  return { theme: scheme, styles: { variables: onChat ? { ...variables, ...appStyleVariables(undefined, APP_ON_CHAT_VARIABLES) } : variables } };
}

export function appHostContext(args: { width: number; maxHeight: number; onChat?: boolean }): AppHostContext {
  let timeZone: string | undefined;
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { timeZone = undefined; }
  return {
    ...appThemeContext(undefined, args.onChat),
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    containerDimensions: { width: Math.round(args.width), maxHeight: Math.round(args.maxHeight) },
    locale: activeLocale(),
    ...(timeZone ? { timeZone } : {}),
    platform: appPlatform(),
    deviceCapabilities: { touch: matches("(pointer: coarse)") || (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0), hover: matches("(hover: hover)") },
    userAgent: `MausBot/${appVersion()}`,
  };
}
