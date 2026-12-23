// A page workflow is an ordinary skill whose references/computer.md holds, in one ```js block, a program that works an app
// on a lent computer. It is written and approved like any skill, whole program shown and bound to its hash, and a page
// names it (show_html `uses`: "run:<skill>") but never sends one. It is not references/script.md: run_workflow would run
// that with a bot's own steps.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WORKFLOW_REFERENCE = "references/computer.md";
const MAX_BYTES = 32 * 1024;
const FENCE = /^```(?:js|javascript)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;
const SETTING = /^(computer|confirm):[ \t]*(.+?)[ \t]*$/gim;

export interface PageWorkflow {
  source: string;
  sha256: string;
  /** The lent computer it runs on, by name; the person's only one when it names none. */
  computer?: string;
  /** What the person is asked before it runs: it sends, pays or deletes. */
  confirm?: string;
}

export function parseWorkflow(markdown: string): PageWorkflow | { error: string } {
  const blocks = [...markdown.matchAll(FENCE)].map((match) => match[1]!);
  if (blocks.length !== 1) return { error: `${WORKFLOW_REFERENCE} must hold exactly one \`\`\`js block with the program; it has ${blocks.length}.` };
  const source = blocks[0]!.trim();
  if (!source) return { error: `${WORKFLOW_REFERENCE}'s \`\`\`js block is empty.` };
  const settings: Record<string, string> = {};
  for (const [, name, value] of markdown.replace(FENCE, "").matchAll(SETTING)) settings[name!.toLowerCase()] = value!.slice(0, 200);
  return {
    source, sha256: createHash("sha256").update(source).digest("hex"),
    ...(settings.computer ? { computer: settings.computer } : {}), ...(settings.confirm ? { confirm: settings.confirm } : {}),
  };
}

/** The workflow of the skill whose SKILL.md is `skillFile`, or null when the skill has none. */
export function readWorkflow(skillFile: string): PageWorkflow | { error: string } | null {
  const path = join(skillFile, "..", WORKFLOW_REFERENCE);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_BYTES) return { error: `${WORKFLOW_REFERENCE} can't be read as a workflow.` };
    return parseWorkflow(readFileSync(path, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : { error: `${WORKFLOW_REFERENCE} can't be read just now (${code ?? "read failed"}).` };
  }
}
