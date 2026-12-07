// The privacy switches as this desktop's own workspace keeps them (config.json `privacy`), under what main's environment
// forces, read the way the server reads them: the packaged app runs plain JavaScript, so it cannot import that module.

const OFF = new Set(["0", "false", "off", "no"]);
const offValue = value => typeof value === "string" && OFF.has(value.trim().toLowerCase());
const doNotTrack = value => typeof value === "string" && value.trim() !== "" && !offValue(value);

/** OMB_TELEMETRY=0 or DO_NOT_TRACK=1: "Share usage data and fetch website icons" is off for this desktop and its server. */
export const usageDataForced = env => offValue(env.OMB_TELEMETRY) || doNotTrack(env.DO_NOT_TRACK);
/** Only OMB_DAILY_CHECKIN=0 turns the daily check-in off; DO_NOT_TRACK does not. */
export const dailyCheckinForced = env => offValue(env.OMB_DAILY_CHECKIN);
const ON = new Set(["1", "true", "on", "yes"]);
/** OMB_OFF_THE_GRID=1: Off the grid, so the desktop sends nothing about the person. */
export const offTheGridForced = env => typeof env.OMB_OFF_THE_GRID === "string" && ON.has(env.OMB_OFF_THE_GRID.trim().toLowerCase());

/** `readConfig()`: the workspace's config.json, parsed; a file that cannot be read counts as one with nothing set.
 * `onboarded`: the workspace's welcome finished, so a person has seen or passed the usage-data question. */
export function desktopPrivacy(readConfig, env = process.env) {
  let config = null;
  try { config = readConfig(); } catch {}
  const privacy = config && typeof config === "object" && config.privacy && typeof config.privacy === "object" ? config.privacy : {};
  const completedAt = config && typeof config === "object" ? config.onboarding?.completedAt : undefined;
  const offTheGrid = offTheGridForced(env) || privacy.offTheGrid === true;
  return {
    usageData: !offTheGrid && !usageDataForced(env) && privacy.usageData !== false,
    dailyCheckin: !offTheGrid && !dailyCheckinForced(env) && privacy.dailyCheckin !== false,
    onboarded: typeof completedAt === "string" && completedAt.trim() !== "",
  };
}
