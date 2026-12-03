import { t } from "./i18n";

const DEFAULT_TEAM_COLLISION = /^Everyone(?: (\d+))?$/;

/** The server names the all-team default group "Everyone" in English (or "Everyone Group" / "Everyone N" on name
 * collision) so it is one stable name on disk; render it in the viewer's language unless someone renamed it. */
export function groupDisplayName(group: { name: string; defaultKind?: "team" | "department" }): string {
  if (group.defaultKind !== "team") return group.name;
  if (group.name === "Everyone" || group.name === "Everyone Group") return t("team.defaultGroup.teamHub");
  const numbered = DEFAULT_TEAM_COLLISION.exec(group.name);
  if (numbered?.[1]) return `${t("team.defaultGroup.teamHub")} ${numbered[1]}`;
  return group.name;
}
