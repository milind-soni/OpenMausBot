// MausBot's two privacy switches, as config.json keeps them and GET /api/config reports them (docs/analytics.md).

/** The server's environment variable that turned a switch off for the server and every page of it. */
export type UsageDataForcedBy = "OMB_TELEMETRY" | "DO_NOT_TRACK";
export type DailyCheckinForcedBy = "OMB_DAILY_CHECKIN";

/**
 * GET /api/config `privacy`. `usageData`: "Share usage data and fetch website icons": page events, the desktop's launch
 * events, @devs feedback, website icons and the engines' own telemetry. `dailyCheckin`: the one anonymous check-in a
 * day. Each is the value in force, after `…ForcedBy`, which is present only while the server's environment holds it off.
 */
export interface PrivacyStatus {
  usageData: boolean;
  usageDataForcedBy?: UsageDataForcedBy;
  dailyCheckin: boolean;
  dailyCheckinForcedBy?: DailyCheckinForcedBy;
}

/** config.json `privacy`: absent means on. */
export interface PrivacyConfig {
  usageData?: boolean;
  dailyCheckin?: boolean;
}

type Env = Record<string, string | undefined>;

const OFF = new Set(["0", "false", "off", "no"]);
const offValue = (value: string | undefined) => value !== undefined && OFF.has(value.trim().toLowerCase());
/** DO_NOT_TRACK (consoledonottrack.com): set to anything but empty, "0" or "false". */
const doNotTrack = (value: string | undefined) => value !== undefined && value.trim() !== "" && !offValue(value);

export function usageDataForcedBy(env: Env): UsageDataForcedBy | undefined {
  if (offValue(env.OMB_TELEMETRY)) return "OMB_TELEMETRY";
  if (doNotTrack(env.DO_NOT_TRACK)) return "DO_NOT_TRACK";
  return undefined;
}

/** DO_NOT_TRACK does not turn the check-in off: only OMB_DAILY_CHECKIN=0 does. */
export function dailyCheckinForcedBy(env: Env): DailyCheckinForcedBy | undefined {
  return offValue(env.OMB_DAILY_CHECKIN) ? "OMB_DAILY_CHECKIN" : undefined;
}

export function privacyStatus(config: PrivacyConfig | undefined, env: Env): PrivacyStatus {
  const usageForced = usageDataForcedBy(env), checkinForced = dailyCheckinForcedBy(env);
  return {
    usageData: !usageForced && config?.usageData !== false,
    ...(usageForced ? { usageDataForcedBy: usageForced } : {}),
    dailyCheckin: !checkinForced && config?.dailyCheckin !== false,
    ...(checkinForced ? { dailyCheckinForcedBy: checkinForced } : {}),
  };
}

/** The Settings page both switches are on, by its page id. */
export const PRIVACY_SETTINGS_PAGE = "privacy";
