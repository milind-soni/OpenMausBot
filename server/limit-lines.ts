// What a person on a team reads when a spending limit keeps a bot from starting: whose limit, when it starts again, and
// who can raise it. The day is the UTC one the limit rolls over on.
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

export function limitLine({ period, resetsAt, bot, automationsOnly }: ReachedLimit, language?: string): string {
  const when = period === "day" ? serverLine(language, "server.limit.tomorrow")
    : serverLine(language, "server.limit.on", { date: new Date(resetsAt).toLocaleDateString(intlLocale(language), { month: "short", day: "numeric", timeZone: "UTC" }) });
  if (bot !== undefined) return serverLine(language, "server.limit.bot", { bot, when });
  return serverLine(language, automationsOnly ? "server.limit.automations" : "server.limit.team", { when });
}

/** The row a turn that did not start leaves; one a limit refused is marked, so the app can offer the setting that raises it. */
export function failedTurnRow(...[cause, flags]: Parameters<typeof failedTurnTool>): ReturnType<typeof failedTurnTool> {
  const words = cause.split(" — ").at(-1)!;
  const refused = (["server.limit.team", "server.limit.automations", "server.limit.bot"] as const).some((key) => isServerLine(key, words));
  return failedTurnTool(cause, refused ? { ...flags, text: { key: TEAM_LIMIT_ROW } } : flags);
}
