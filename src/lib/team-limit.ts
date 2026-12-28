import { useStoreSelector } from "@/state/store-select";
import { namesLocale } from "./clock-time";
import { t } from "./i18n";
import { useSharedClock } from "./shared-clock";
import { useTeamShell } from "./team-shell";

/** The day a limit starts over, which is a UTC one. */
export const limitDay = (resetsAt: number): string => new Date(resetsAt).toLocaleDateString(namesLocale(), { month: "short", day: "numeric", timeZone: "UTC" });

/** What a team's layout says while the team's limit stops every bot, in the words the server refuses a message with; null
 * while they work. */
export function useTeamLimit(): string | null {
  const shell = useTeamShell(), resetsAt = useStoreSelector((state) => state.config?.teamLimit?.resetsAt);
  const now = useSharedClock(60_000, shell && resetsAt !== undefined);
  return shell && resetsAt !== undefined && resetsAt > now ? t("server.limit.team", { when: t("server.limit.on", { date: limitDay(resetsAt) }) }) : null;
}
