// skill_manage patch, and the frontmatter mark on a skill that holds rules the person stated, as a change to the request
// before it is staged: a patch becomes the update it amounts to, so every update rule (learned only, Undo) applies to it
// unchanged.
import { parseSkillMd, readSkillFrontmatter } from "../shared/skill-md.ts";
import { createHash } from "node:crypto";

/** The frontmatter `source` of a skill the bot wrote from the person's own rules in a conversation. */
export const PERSON_RULE_SOURCE = "person-rule";

export function holdsPersonRules(skillMd: string | null | undefined): boolean {
  return typeof skillMd === "string" && readSkillFrontmatter(skillMd)?.fields.source === PERSON_RULE_SOURCE;
}

/** `skillMd` with `source: person-rule` as its frontmatter's source line, replacing any other source line. */
export function markPersonRules(skillMd: string): string {
  if (holdsPersonRules(skillMd)) return skillMd;
  const match = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---)/.exec(skillMd);
  if (!match) return skillMd;
  const lines = match[2]!.split(/\r?\n/).filter((line) => !/^source:/i.test(line));
  return `${match[1]}${[...lines, `source: ${PERSON_RULE_SOURCE}`].join("\n")}${match[3]}${skillMd.slice(match[0].length)}`;
}

function occurrences(text: string, part: string): number {
  let count = 0;
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length)) count += 1;
  return count;
}

/** One exact, unique replacement in a SKILL.md, checked again as a whole skill of the same name. */
export function patchSkillText(current: string, oldString: string, newString: string): { skillMd: string } | { error: string } {
  if (!oldString) return { error: "patch needs old_string: the exact passage of SKILL.md to replace." };
  if (oldString === newString) return { error: "patch old_string and new_string are the same: nothing would change." };
  const found = occurrences(current, oldString);
  if (found === 0) return { error: "old_string is not in the current SKILL.md. Read the file again and copy the passage exactly, whitespace included." };
  if (found > 1) return { error: `old_string appears ${found} times in SKILL.md. Include more of the text around it so it matches exactly once.` };
  const at = current.indexOf(oldString);
  const skillMd = current.slice(0, at) + newString + current.slice(at + oldString.length);
  const before = parseSkillMd(current);
  const after = parseSkillMd(skillMd);
  if ("error" in after) return { error: `the patched SKILL.md is not valid: ${after.error}` };
  if (!("error" in before) && after.name !== before.name) return { error: `a patch cannot rename the skill: its name must stay "${before.name}".` };
  return { skillMd };
}

/** The request as staging reads it: a patch as an update with the patched file, and a skill the person's rules are in
 * marked so: one created or rewritten with person_rules, and any the bot patches in a conversation, which is how a
 * correction reaches it. The mark stays on every later change. A create for the task a skill of the person's own rules
 * already covers is refused, pointing to a patch. `read`: the bot's current SKILL.md of that name; `personRuleSkills`:
 * the bot's learned skills that hold the person's own rules, whole. */
export function skillWriteRequest<T extends Record<string, unknown>>(
  body: T,
  read: (name: string) => string | null,
  personRuleSkills: () => readonly string[] = () => [],
): T | { patchError: string } {
  const name = typeof body.skill_name === "string" ? body.skill_name.trim() : "";
  const incoming = Array.isArray(body.files) ? body.files : Array.isArray(body.references) ? body.references : [];
  const skillMdFile = incoming.find((file) =>
    Boolean(file) && typeof file === "object" && (file as { path?: unknown }).path === "SKILL.md") as
      { path?: unknown; content?: unknown; encoding?: unknown } | undefined;
  if (skillMdFile?.encoding === "base64") return { patchError: "SKILL.md must be UTF-8 text, not base64." };
  const skillMdFromFiles = typeof skillMdFile?.content === "string" ? skillMdFile.content : "";
  if (skillMdFromFiles && typeof body.skill_md === "string" && body.skill_md !== skillMdFromFiles) {
    return { patchError: "skill_md and the SKILL.md entry in files disagree; send the same bytes once." };
  }
  const sideFiles = incoming.filter((file) => !(Boolean(file) && typeof file === "object" && (file as { path?: unknown }).path === "SKILL.md"));
  const normalized = skillMdFromFiles && typeof body.skill_md !== "string"
    ? { ...body, skill_md: skillMdFromFiles, files: sideFiles }
    : incoming.length ? { ...body, files: sideFiles } : body;
  body = normalized;
  const duplicate = body.action === "create" && typeof body.skill_md === "string" ? personRuleSkillFor(body.skill_md, personRuleSkills()) : null;
  if (duplicate) return { patchError: `"${duplicate}" already holds the person's own rules for this kind of task: change it with action "patch" and skill_name "${duplicate}" instead of creating a second skill.` };
  let request: T = body;
  const baseText = name ? read(name) : null;
  if (body.action === "patch") {
    if (!name) return { patchError: "skill_manage patch needs skill_name: the exact name from skills_list." };
    const current = baseText;
    if (current === null) return { patchError: `no skill named "${name}" to patch: copy the exact name from skills_list, or create it.` };
    const patched = patchSkillText(current, typeof body.old_string === "string" ? body.old_string : "", typeof body.new_string === "string" ? body.new_string : "");
    if ("error" in patched) return { patchError: patched.error };
    const source = typeof body.source === "string" && body.source.trim() ? body.source : "conversation";
    request = { ...body, action: "update", skill_md: patched.skillMd, source };
  }
  if (request.action === "sync") request = { ...request, action: "update", replace_files: true };
  if ((request.action !== "create" && request.action !== "update") || typeof request.skill_md !== "string") return request;
  const keeps = request.action === "update" && name !== "" && holdsPersonRules(read(name));
  const marked = body.person_rules === true || body.action === "patch" || keeps ? { ...request, skill_md: markPersonRules(request.skill_md) } : request;
  // The text an update was built from: staging refuses the item when the skill changed in the meantime.
  return request.action === "update" && baseText !== null
    ? { ...marked, base_sha256: createHash("sha256").update(baseText).digest("hex") }
    : marked;
}

const TASK_FILLER = new Set([
  "a", "an", "the", "of", "for", "to", "and", "in", "on", "with", "from", "my", "our", "your", "their", "person", "use", "when",
  "how", "do", "doing", "write", "writing", "make", "making", "create", "creating", "skill", "rule", "format", "style",
  "template", "structure", "structured", "guide", "guidelines",
]);

/** The words that name a kind of task, without filler and with a plain plural folded: "meeting-recaps" and "recaps of
 * meetings" both give meeting and recap. */
function taskWords(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word))
    .filter((word) => !TASK_FILLER.has(word)));
}

/** Whether `wider` names the same task as `held`, or that task with at most one more word ("client-meeting-recaps"). */
function sameWords(held: ReadonlySet<string>, wider: ReadonlySet<string>): boolean {
  if (!held.size || [...held].some((word) => !wider.has(word))) return false;
  return wider.size === held.size || (held.size >= 2 && wider.size === held.size + 1);
}

const useWhen = (description: string) => /\buse when\s+([^.]*)/i.exec(description)?.[1] ?? "";

/** Whether a new skill is for the same kind of task as an existing one: the same or near-same name, or the same "Use when
 * <task>" description. */
export function sameTask(existing: { name: string; description: string }, proposed: { name: string; description: string }): boolean {
  if (sameWords(taskWords(existing.name), taskWords(proposed.name))) return true;
  const held = taskWords(useWhen(existing.description));
  const wanted = taskWords(useWhen(proposed.description));
  return held.size > 0 && held.size === wanted.size && [...held].every((word) => wanted.has(word));
}

/** The skill holding the person's own rules that `skillMd` would duplicate, among `skillTexts`; null when none. */
export function personRuleSkillFor(skillMd: string, skillTexts: readonly string[]): string | null {
  const proposed = parseSkillMd(skillMd);
  if ("error" in proposed) return null;
  for (const text of skillTexts) {
    const existing = parseSkillMd(text);
    if (!("error" in existing) && holdsPersonRules(text) && sameTask(existing, proposed)) return existing.name;
  }
  return null;
}
