// What a person on a team reads when a spending limit keeps a bot from starting: whose limit, and when it starts again.
// The day is the UTC one the limit rolls over on.
import { failedTurnTool } from "../shared/failed-turn.ts";
import { TEAM_LIMIT_ROW } from "../shared/setting-fixes.ts";
import { intlLocale } from "./language.ts";
import { isServerLine, serverLine } from "./server-lines.ts";

export interface ReachedLimit {
  period: "day" | "month";
  resetsAt: number;
  /** The limit is this bot's own; absent when it is the whole team's. */
  bot?: string;
  /** People's own messages still run: only automations wait. */
  automationsOnly?: boolean;
}

const startsAgain = ({ period, resetsAt }: ReachedLimit, language?: string) => period === "day" ? serverLine(language, "server.limit.tomorrow")
  : serverLine(language, "server.limit.on", { date: new Date(resetsAt).toLocaleDateString(intlLocale(language), { month: "short", day: "numeric", timeZone: "UTC" }) });

export function limitLine(limit: ReachedLimit, language?: string): string {
  const when = startsAgain(limit, language);
  if (limit.bot !== undefined) return serverLine(language, "server.limit.bot", { bot: limit.bot, when });
  return serverLine(language, limit.automationsOnly ? "server.limit.automations" : "server.limit.team", { when });
}

/** The same as news for someone who can raise it. */
export function limitNews(limit: ReachedLimit, language?: string): string {
  if (limit.bot !== undefined) return limitLine(limit, language);
  return serverLine(language, limit.automationsOnly ? "server.limit.newsAutomations" : "server.limit.newsTeam", { when: startsAgain(limit, language) });
}

/** The row a turn that did not start leaves; one a limit refused is marked, so the app can offer the setting that raises it. */
export function failedTurnRow(...[cause, flags]: Parameters<typeof failedTurnTool>): ReturnType<typeof failedTurnTool> {
  const words = cause.split(" — ").at(-1)!;
  const refused = (["server.limit.team", "server.limit.automations", "server.limit.bot"] as const).some((key) => isServerLine(key, words));
  return failedTurnTool(cause, refused ? { ...flags, text: { key: TEAM_LIMIT_ROW } } : flags);
}
