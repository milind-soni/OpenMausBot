import { isSkillSwitchAction, skillSwitchVerb } from "../../shared/skill-request.ts";
import { argumentNames } from "./agents-schema.ts";
import { fullInputSchema } from "./agents-catalog.ts";
import type { HarnessClient, Json } from "./agents-client.ts";

export const SKILL_MANAGE_TOOL = "skill_manage";

interface SkillManageDeps {
  args: Json;
  api: HarnessClient["api"];
  botId: string;
  threadId: string;
  completed(r: Json, subject: string): { text: string; isError?: boolean } | undefined;
}

/** skill_manage turns each action into a stage call, so the person sees one card and the bot gets one sentence back. */
export async function callSkillManageTool(deps: SkillManageDeps): Promise<{ text: string; isError?: boolean }> {
  const args = deps.args;
  if (args.action === "teammates") return deps.completed(await deps.api("/api/internal/skills/stage", { method: "POST", body: JSON.stringify({ fromBotId: deps.botId, fromThreadId: deps.threadId, action: "teammates", changes: args.changes }) }), "the change to your teammates' skills")
    ?? { text: "A confirmation card is now visible to the user listing every teammate skill to turn on or off. Nothing changes until they approve it. End this turn and wait for the decision." };
  if (isSkillSwitchAction(args.action)) {
    const skillName = typeof args.skill_name === "string" ? args.skill_name.trim() : "";
    const verb = skillSwitchVerb(args.action);
    if (!skillName) return { text: `skill_manage needs skill_name to ${verb} a skill. Copy the exact name from skills_list.`, isError: true };
    const r = await deps.api("/api/internal/skills/stage", {
      method: "POST",
      body: JSON.stringify({ fromBotId: deps.botId, fromThreadId: deps.threadId, action: args.action, skill_name: skillName }),
    });
    const completed = deps.completed(r, `a request to ${verb} skill “${skillName}”`);
    if (completed) return completed;
    return {
      text: `A confirmation card is now visible to the user to ${verb} skill “${skillName}”. Nothing changes until they approve it. End this turn and wait for the decision.`,
    };
  }
  if (args.action === "rename") {
    const skillName = typeof args.skill_name === "string" ? args.skill_name.trim() : "";
    const newName = typeof args.new_name === "string" ? args.new_name.trim() : "";
    if (!skillName || !newName) {
      return { text: "skill_manage needs skill_name (the exact name from skills_list) and new_name to rename a skill.", isError: true };
    }
    const baseRevision = typeof args.base_revision === "string" ? args.base_revision.trim() : "";
    if (!baseRevision) {
      return { text: `skill_manage needs base_revision to rename skill “${skillName}”: call skills_list and pass the revision it lists for that skill.`, isError: true };
    }
    const r = await deps.api("/api/internal/skills/stage", {
      method: "POST",
      body: JSON.stringify({ fromBotId: deps.botId, fromThreadId: deps.threadId, action: "rename", skill_name: skillName, new_name: newName, base_revision: baseRevision }),
    });
    return deps.completed(r, `renaming skill “${skillName}” to “${newName}”`)
      ?? { text: `The rename of skill “${skillName}” to “${newName}” did not complete.`, isError: true };
  }
  if (args.action !== "create" && args.action !== "update" && args.action !== "import") {
    return { text: `skill_manage action must be "create", "update", "rename", "import", "enable", "disable", "delete" or "teammates". It takes ${argumentNames(fullInputSchema(SKILL_MANAGE_TOOL))}.`, isError: true };
  }
  const skillMd = typeof args.skill_md === "string" ? args.skill_md : "";
  if (!skillMd.trim() && args.action !== "import") {
    return { text: 'skill_manage needs skill_md: the full SKILL.md including YAML frontmatter, e.g. "---\\nname: file-expense\\ndescription: Files an expense in the company portal.\\n---\\n\\n# File expense\\n".', isError: true };
  }
  const source = typeof args.source === "string" ? args.source.trim() : "";
  if (!source) {
    return { text: 'skill_manage needs source: the URL, folder, or "conversation" used to author the skill (for import, the GitHub or skills.sh link).', isError: true };
  }
  const skillName = typeof args.skill_name === "string" ? args.skill_name.trim() : "";
  if (args.action === "update" && !skillName) {
    return { text: "skill_manage needs skill_name for an update. Copy the exact name from skills_list.", isError: true };
  }
  const r = await deps.api("/api/internal/skills/stage", {
    method: "POST",
    body: JSON.stringify({
      fromBotId: deps.botId, fromThreadId: deps.threadId,
      action: args.action,
      skill_name: skillName || undefined,
      skill_md: skillMd,
      ...(Array.isArray(args.references) ? { references: args.references } : {}),
      gist: typeof args.gist === "string" ? args.gist : undefined,
      base_revision: typeof args.base_revision === "string" ? args.base_revision : undefined,
      source, ...(args.all_bots === true ? { all_bots: true } : {}),
    }),
  });
  const nameLabel = typeof r.name === "string" ? r.name : "the skill";
  const warningText = Array.isArray(r.warnings) && r.warnings.length ? `\n\nScan warnings:\n- ${r.warnings.join("\n- ")}` : "";
  const completed = deps.completed(r, args.action === "update" ? `the update to skill “${nameLabel}”` : `the new skill “${nameLabel}”`);
  if (completed) return { ...completed, text: completed.text + warningText };
  const status = args.action === "update"
    ? "The current version remains unchanged until the user reviews and applies the update."
    : "The skill is staged and inactive until the user reviews and enables it.";
  const proposal = args.action === "update" ? `updating skill “${nameLabel}”` : `new skill “${nameLabel}”`;
  return {
    text: `A confirmation card is now visible to the user for ${proposal}.${warningText}\n\n${status} End this turn and wait for the decision.`,
  };
}
