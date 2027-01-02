import { skillSections } from "../skill-ownership/sections.ts";
import { MUST_LIST_MAX, MUST_RULE_MAX, parseMustRule } from "../skill-ownership/must-check.ts";

// Only explicit, mechanically checkable bullets. Keep skill text out of model requests.
export function mandatoryRules(text:string|null) {
  if (!text) return [];
  return skillSections(text).filter(section=>/^must[ -]list$/i.test(section.title))
    .flatMap(section=>section.text.split(/\r?\n/))
    .map(line=>/^\s*[-*+]\s+(.+?)\s*$/.exec(line)?.[1]??"")
    .filter(line=>line && line.length<=MUST_RULE_MAX && parseMustRule(line).check)
    .slice(0,MUST_LIST_MAX);
}
