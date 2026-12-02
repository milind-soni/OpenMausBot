import { t } from "./i18n";

/** The server names the all-team default group "Everyone" in English so it is one stable name on disk; render it in the
 * viewer's language unless someone renamed it to something else. */
export function groupDisplayName(group: { name: string; defaultKind?: "team" | "department" }): string {
  if (group.defaultKind === "team" && group.name === "Everyone") return t("team.defaultGroup.teamHub");
  return group.name;
}
