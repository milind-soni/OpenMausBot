// Claude Code 2.1.337 lists every skill it ships with, each with a description written for a person at a terminal, on
// every model request: about 1,900 tokens on a bot's "hi". Its `skillOverrides` setting takes "name-only" (listed
// without its description, still loaded by name with the Skill tool) and "off".

type SkillListing = "on" | "name-only" | "user-invocable-only" | "off";

/** Skills that ship with Claude Code, listed by name only in a bot turn. Workflow authoring is off: a bot turn has no
 * Workflow tool. */
export const CLAUDE_BUNDLED_SKILL_LISTING: Readonly<Record<string, SkillListing>> = {
  "claude-api": "name-only",
  "claude-approvals": "name-only",
  "code-review": "name-only",
  dataviz: "name-only",
  "fewer-permission-prompts": "name-only",
  init: "name-only",
  "keybindings-help": "name-only",
  "plugin-authoring": "name-only",
  run: "name-only",
  "security-review": "name-only",
  simplify: "name-only",
  "update-config": "name-only",
  "workflow-authoring": "off",
};
