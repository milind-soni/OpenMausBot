export const MUST_LIST_MAX = 12;
export const MUST_RULE_MAX = 200;

type Check =
  | { kind: "opener"; pattern: RegExp }
  | { kind: "banned"; words: string[] };

export interface MustRule {
  rule: string;
  check?: Check;
}

export interface MustViolation {
  rule: string;
  found: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const unquote = (text: string) => text.trim().replace(/^["“'‘]|["”'’.]$/g, "").replace(/["”'’]$/, "").trim();

function phrasePattern(phrase: string): string {
  return phrase.split(/(<[\w -]+>)/).map((part) => /^<[\w -]+>$/.test(part) ? "[^\\s,.!?]+" : escape(part).replace(/\s+/g, "\\s+")).join("");
}

function bannedWords(list: string): string[] {
  return list.split(/,|\/|\bor\b|\band\b/i).map(unquote).filter((word) => word.length > 1);
}

/** The deterministic check a must-list line carries, when it has one; any other rule is still shown to the bot. */
export function parseMustRule(rule: string): MustRule {
  const text = rule.replace(/\s+/g, " ").trim().slice(0, MUST_RULE_MAX);
  const opener = /^never (?:open|start|begin)(?: a [\w -]+?)? (?:with|by saying) (.+)$/i.exec(text);
  if (opener) return { rule: text, check: { kind: "opener", pattern: new RegExp(`^\\W*${phrasePattern(unquote(opener[1]!))}\\b`, "i") } };
  const never = /^(?:never (?:use|say|write)(?: the words?)?|banned(?: words)?:) (.+)$/i.exec(text) ?? /^no ((?:["“][^"”]+["”][,\s]*(?:or\s+|and\s+)?)+)\.?$/i.exec(text);
  if (never) {
    const words = bannedWords(never[1]!);
    if (words.length && words.every((word) => word.split(" ").length <= 3)) return { rule: text, check: { kind: "banned", words } };
  }
  return { rule: text };
}

export function parseMustList(lines: readonly string[]): MustRule[] {
  return lines.map((line) => line.trim()).filter(Boolean).slice(0, MUST_LIST_MAX).map(parseMustRule);
}

/** The rules `draft` breaks among those that can be checked without a model. */
export function checkDraft(draft: string, rules: readonly MustRule[]): MustViolation[] {
  const violations: MustViolation[] = [];
  for (const { rule, check } of rules) {
    if (!check) continue;
    if (check.kind === "opener") {
      const found = check.pattern.exec(draft.trimStart());
      if (found) violations.push({ rule, found: found[0].trim() });
      continue;
    }
    for (const word of check.words) {
      const found = new RegExp(`\\b${escape(word).replace(/\s+/g, "\\s+")}\\b`, "i").exec(draft);
      if (found) {
        violations.push({ rule, found: found[0] });
        break;
      }
    }
  }
  return violations;
}

/** The instruction for the one fix pass: the draft, the broken rules, and nothing else to change. */
export function fixPrompt(draft: string, skill: string, violations: readonly MustViolation[]): string {
  return [
    `Rewrite this reply so it follows the must-list of the skill "${skill}". Change only what breaks a rule; keep everything else word for word, in the same language and format.`,
    "Rules it breaks:",
    ...violations.map((violation) => `- ${violation.rule} (found: "${violation.found}")`),
    "Answer with the corrected reply only.",
    "<reply>",
    draft,
    "</reply>",
  ].join("\n");
}
