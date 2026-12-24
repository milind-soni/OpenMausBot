import { t } from "./i18n";

const DEFAULT_TEAM_COLLISION = /^Everyone(?: (\d+))?$/;
const DEPARTMENT_BULLETIN = /^Default team group for the (.+) department\. Start a new thread for each project, request, or discussion\.$/;
const TEAM_BULLETIN =
  "Default all-team coordination group. Use threads here to coordinate across departments and keep everyone aligned.";

/** The server names the all-team default group "Everyone" in English (or "Everyone Group" / "Everyone N" on name
 * collision) so it is one stable name on disk; render it in the viewer's language unless someone renamed it. */
export function groupDisplayName(group: { name: string; defaultKind?: "team" | "department" }): string {
  if (group.defaultKind !== "team") return group.name;
  if (group.name === "Everyone" || group.name === "Everyone Group") return t("team.defaultGroup.teamHub");
  const numbered = DEFAULT_TEAM_COLLISION.exec(group.name);
  if (numbered?.[1]) return `${t("team.defaultGroup.teamHub")} ${numbered[1]}`;
  return group.name;
}

/** Default groups save their opening bulletin in English; show it in the viewer's language while its first line is still
 * that English. An edited or cleared bulletin is shown as written. */
export function groupDisplayBulletin(group: { bulletin: string }): string {
  const newline = group.bulletin.indexOf("\n");
  const first = newline < 0 ? group.bulletin : group.bulletin.slice(0, newline);
  const rest = group.bulletin.slice(first.length);
  const department = DEPARTMENT_BULLETIN.exec(first)?.[1];
  if (department) return t("team.defaultGroup.departmentBulletin", { name: department }) + rest;
  if (first === TEAM_BULLETIN) return t("team.defaultGroup.teamBulletin") + rest;
  return group.bulletin;
}
