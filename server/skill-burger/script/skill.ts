// A script Skill Burger is an ordinary skill whose references/script.md holds its program in one ```js block. It is
// written with skill_manage like any skill, so the person sees the whole program on the approval card (every reference
// file is shown there in full, bound to its hash) before it can run; every change to it is approved the same way. Only
// a skill that is on for the bot, as reviewed, is ever read here.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SCRIPT_REFERENCE = "references/script.md";
const SCRIPT_MAX_BYTES = 32 * 1024;
const FENCE = /^```(?:js|javascript)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;

/** The program in a script reference's text: its one ```js block. */
export function extractScript(markdown: string): { source: string } | { error: string } {
  const blocks = [...markdown.matchAll(FENCE)].map((match) => match[1]!);
  if (blocks.length !== 1) return { error: `${SCRIPT_REFERENCE} must hold exactly one \`\`\`js block with the program; it has ${blocks.length}.` };
  const source = blocks[0]!.trim();
  return source ? { source } : { error: `${SCRIPT_REFERENCE}'s \`\`\`js block is empty.` };
}

/** The program of the skill whose SKILL.md is `skillFile`, or null when the skill has no script reference. */
export function readScriptSkill(skillFile: string): { source: string; sha256: string } | { error: string } | null {
  const path = join(skillFile, "..", SCRIPT_REFERENCE);
  let text: string;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > SCRIPT_MAX_BYTES) return { error: `${SCRIPT_REFERENCE} can't be read as a script.` };
    text = readFileSync(path, "utf8");
  } catch (error) {
    // Only a missing file means the skill has no script; any other failure is the disk's, and may pass.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return { error: `${SCRIPT_REFERENCE} can't be read just now (${code ?? "read failed"}).` };
  }
  const found = extractScript(text);
  if ("error" in found) return found;
  return { source: found.source, sha256: createHash("sha256").update(found.source).digest("hex") };
}
