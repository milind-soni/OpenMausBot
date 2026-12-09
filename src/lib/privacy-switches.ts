// The two privacy switches as Settings and the welcome change them: this page's own choice (lib/usage-data.ts) and the
// server's config.json `privacy`, which @devs, the engines and the server's own check-in read.
import { useSyncExternalStore } from "react";
import type { PrivacyConfig } from "../../shared/privacy";
import type { ConfigStatus } from "@/state/config-status";
import { api } from "@/state/api";
import { setAnalyticsEnabled } from "./analytics";
import { onUsageDataChange, remoteIconsAllowed, usageDataOn } from "./usage-data";

/** "Share usage data and fetch website icons" as it stands on this page, kept current. */
export const useUsageDataOn = (): boolean => useSyncExternalStore(onUsageDataChange, usageDataOn, usageDataOn);

/** Website icons may be fetched now, kept current. */
export const useRemoteIcons = (): boolean => useSyncExternalStore(onUsageDataChange, remoteIconsAllowed, remoteIconsAllowed);

async function savePrivacy(privacy: PrivacyConfig): Promise<ConfigStatus> {
  return api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ privacy }), signal: AbortSignal.timeout(10_000) });
}

/** This page's choice, and the server's where this person may change its settings (`canSave`); the server's new
 * settings come back, or null when only this page's choice was kept. */
export async function saveUsageData(on: boolean, canSave: boolean): Promise<ConfigStatus | null> {
  setAnalyticsEnabled(on);
  return canSave ? savePrivacy({ usageData: on }) : null;
}

export const saveDailyCheckin = (on: boolean): Promise<ConfigStatus> => savePrivacy({ dailyCheckin: on });

/** Off the grid leaves both detailed choices as they are, so turning it off again brings them back. */
export const saveOffTheGrid = (on: boolean): Promise<ConfigStatus> => savePrivacy({ offTheGrid: on });
