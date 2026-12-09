// "Share usage data and fetch website icons" as it stands on this page: this page's own choice (the desktop app's for
// its own page, else this page's storage), under the server's say (GET /api/config `privacy`). analytics.ts sends by
// it; website icons and Settings read it.
import type { PrivacyStatus, UsageDataForcedBy } from "../../shared/privacy";

// Read before init(): an opted-out install must never call posthog.init(), so no request leaves the machine.
export const OPT_OUT_KEY = "omb-analytics-opt-out";
// The desktop app's own page is served on whichever of its ports was free, and each port has its own storage.
export const desktopSwitch = () => globalThis.window?.ogb?.desktopAnalytics;

// Outranks storage, so a rejected write cannot lose an opt-out.
let choice: boolean | undefined;
/** The server's switches: undefined until its settings arrive, null from an older server, which holds nothing off. */
let server: PrivacyStatus | null | undefined;
/** The welcome finished, or never shows here: with no choice saved, the switch's default stands. */
let onboarded = false;
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

/** This page's own choice; on until turned off. */
export function localUsageChoice(): boolean {
  if (choice !== undefined) return choice;
  const desktop = desktopSwitch()?.enabled();
  if (typeof desktop === "boolean") return desktop;
  try {
    return localStorage.getItem(OPT_OUT_KEY) !== "1";
  } catch {
    return true;
  }
}

export function usageDataOn(): boolean {
  return server?.usageData !== false && localUsageChoice();
}

/** Off the grid is on for this page's server: MausBot sends nothing about the person, whatever the detailed switches say. */
export const offTheGrid = (): boolean => server?.offTheGrid === true;

/** The server's environment variable holding usage data off for every page of it, if one does. */
export const usageDataForcedBy = (): UsageDataForcedBy | undefined => server?.usageDataForcedBy ?? undefined;

/** Website icons may be fetched: the switch is on, and the server has said it does not hold it off. */
export const remoteIconsAllowed = (): boolean => server !== undefined && usageDataOn();

/** Called whenever the choice, the server's say or the welcome's state changes. */
export function onUsageDataChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** A choice this page, or this desktop, already made and kept (a silenced desktop run reads as one kept off). */
export function choiceSaved(): boolean {
  if (choice !== undefined) return true;
  if (typeof desktopSwitch()?.enabled() === "boolean") return true;
  try {
    return localStorage.getItem(OPT_OUT_KEY) !== null;
  } catch {
    return false;
  }
}

/** Nothing is sent before the server's settings arrive, nor, on a first run, before the welcome's question is answered. */
export const usageEventsMayStart = (): boolean => server !== undefined && (onboarded || choiceSaved());

/** Keeps this page's choice, and the desktop app's for its own page; resolves once the desktop app has it. The desktop
 * app deletes its analytics id with the switch off and makes a new one once it is on again. */
export function setLocalUsageChoice(enabled: boolean): Promise<void> {
  choice = enabled;
  const desktop = desktopSwitch()?.set?.(enabled).catch(() => {}) ?? Promise.resolve();
  try {
    localStorage.setItem(OPT_OUT_KEY, enabled ? "0" : "1");
  } catch {
  }
  changed();
  return desktop;
}

/** The server's settings arrived (GET /api/config `privacy`; absent from an older server). */
export function serverPrivacyArrived(privacy: PrivacyStatus | undefined) {
  server = privacy ?? null;
  changed();
}

/** The welcome finished without the question, or never shows on this page: the default stands, and what waited may go. */
export function analyticsOnboardingPassed() {
  if (onboarded) return;
  onboarded = true;
  changed();
}

/** The welcome finished without asking: with no choice kept yet, the default (on) is kept as its answer; a kept choice
 * stands as it is. */
export function settleAnalyticsChoice() {
  onboarded = true;
  if (choiceSaved()) changed();
  else void setLocalUsageChoice(true);
}
