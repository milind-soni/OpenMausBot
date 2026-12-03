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

/** Default groups save their opening bulletin in English; show it in the viewer's language until someone edits it. */
export function groupDisplayBulletin(group: {
  bulletin: string;
  section?: string | null;
  defaultKind?: "team" | "department";
}): string {
  const first = group.bulletin.split("\n")[0] ?? "";
  if (group.defaultKind === "department" || DEPARTMENT_BULLETIN.test(first)) {
    const name = group.section?.trim() || DEPARTMENT_BULLETIN.exec(first)?.[1]?.trim();
    if (name) {
      const localized = t("team.defaultGroup.departmentBulletin", { name });
      const rest = group.bulletin.slice(first.length);
      return localized + rest;
    }
  }
  if (group.defaultKind === "team" || first === TEAM_BULLETIN) {
    const localized = t("team.defaultGroup.teamBulletin");
    const rest = group.bulletin.slice(first.length);
    return localized + rest;
  }
  return group.bulletin;
}
