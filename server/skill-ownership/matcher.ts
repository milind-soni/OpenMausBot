export interface MatchableSkill {
  name: string;
  description: string;
  triggers?: readonly string[];
  mustList?: readonly string[];
  /** Section titles, so a lesson about one section finds its skill. */
  sections?: readonly string[];
  /** The skill's text, read only when routing a lesson to the rule it breaks. */
  body?: string;
}

export const MAX_ATTACHED = 1;
const TRIGGER_SCORE = 10;
const NAME_SCORE = 3;
const MIN_SCORE = 2;

const STOP = new Set([
  "with", "that", "this", "from", "your", "into", "when", "what", "which", "them", "they", "their", "then", "than", "have",
  "will", "would", "should", "could", "about", "every", "each", "only", "also", "more", "most", "some", "such", "just",
  "like", "make", "made", "does", "done", "doing", "used", "using", "work", "task", "tasks", "skill", "skills", "these",
  "those", "there", "here", "where", "while", "after", "before", "over", "under", "need", "needs", "want", "wants", "please",
]);

export function stem(word: string): string {
  const lower = word.toLowerCase();
  for (const end of ["ings", "ing", "ies", "es", "ed", "s", "e"]) {
    if (lower.length - end.length >= 4 && lower.endsWith(end)) return end === "ies" ? `${lower.slice(0, -3)}y` : lower.slice(0, -end.length);
  }
  return lower;
}

/** Two- and three-letter words that carry no topic; any other short word (seo, ui, ux, api, pr, omb) is kept. */
const SHORT_STOP = new Set([
  "an", "as", "at", "be", "by", "do", "go", "he", "if", "in", "is", "it", "me", "my", "no", "of", "on", "or", "so", "to", "up", "us", "we",
  "the", "and", "for", "you", "our", "are", "can", "not", "but", "all", "any", "its", "how", "why", "who", "get", "set", "new", "one",
  "two", "out", "off", "own", "too", "via", "per", "was", "has", "had", "her", "him", "his", "she", "may", "now", "see", "way", "use",
  "let", "put", "say", "few", "yes", "did", "got", "i'm", "it's", "let's", "don", "isn", "what",
]);

export function contentWords(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z][a-z'-]+/g) ?? [])
    .filter((word) => (word.length >= 4 ? !STOP.has(word) : !SHORT_STOP.has(word))).map(stem));
}

/** The share of the smaller set's words that the other also has. */
export function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (!small.size) return 0;
  let shared = 0;
  for (const word of small) if (large.has(word)) shared += 1;
  return shared / small.size;
}

/** A whole phrase: "quote" is in "send the quote", not in "who quoted that". */
const phraseIn = (phrase: string, lower: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${phrase.toLowerCase().trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[\s-]+/g, "[\\s-]+")}(?![\\p{L}\\p{N}])`, "u").test(lower);

/** How strongly `text` is about `skill`: explicit triggers first, then words of its name, then of its description. */
export function matchScore(text: string, skill: MatchableSkill, extra = ""): number {
  const lower = text.toLowerCase();
  const words = contentWords(text);
  let score = 0;
  const about = contentWords(`${skill.description} ${extra}`);
  let overlap = 0;
  for (const word of about) if (words.has(word)) overlap += 1;
  for (const trigger of skill.triggers ?? []) if (trigger.trim() && phraseIn(trigger, lower) && (/\s/.test(trigger.trim()) || overlap >= 1)) score += TRIGGER_SCORE;
  const parts = skill.name.split("-").filter((part) => part.length >= 2 && !SHORT_STOP.has(part));
  if (phraseIn(skill.name, lower)) score += NAME_SCORE * 2;
  else if (parts.length >= 2 && parts.filter((part) => words.has(stem(part))).length >= 2) score += NAME_SCORE;
  return score + (overlap >= 2 ? overlap : 0);
}

/** The one skill a turn's text is about, if any: a word match, never a model call. */
export function matchSkills<T extends MatchableSkill>(text: string, skills: readonly T[]): T[] {
  return skills
    .map((skill) => ({ skill, score: matchScore(text, skill) }))
    .filter(({ score }) => score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
    .slice(0, MAX_ATTACHED)
    .map(({ skill }) => skill);
}

/** The skill a review lesson belongs to. The review's own choice stands, unless the lesson speaks to another loaded
 * skill's must-list (two of its words, or a word or opener that list bans) and not to the named skill's: then it is that
 * other skill's rule. When the named skill is not among those loaded, the best word match among them wins. */
export function routeLesson<T extends MatchableSkill>(lesson: string, named: string | undefined, loaded: readonly T[], mustConflict: (lesson: string, skill: T) => boolean = mustListConflict): T | undefined {
  if (!loaded.length) return undefined;
  const mine = loaded.find((skill) => skill.name === named);
  if (mine) {
    if (mustConflict(lesson, mine)) return mine;
    return loaded.find((skill) => skill !== mine && mustConflict(lesson, skill)) ?? mine;
  }
  const scored = loaded.map((skill) => ({
    skill,
    score: matchScore(lesson, { ...skill, triggers: [] }, [...(skill.mustList ?? []), ...(skill.sections ?? []), skill.body ?? ""].join(" ")),
  }));
  const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
  return best.score > 0 ? best.skill : undefined;
}

const RULE_FRAME = new Set(["never", "always", "must", "don't", "avoid", "use", "keep", "make", "open", "start", "write"].map(stem));

/** Whether a lesson restates or sharpens one of the skill's must-list rules. */
export function mustListConflict(lesson: string, skill: MatchableSkill): boolean {
  const words = contentWords(lesson);
  return (skill.mustList ?? []).some((rule) => {
    let shared = 0;
    for (const word of contentWords(rule)) if (words.has(word) && !RULE_FRAME.has(word)) shared += 1;
    if (shared >= 2) return true;
    const quoted = [...rule.matchAll(/["“]([^"”]+)["”]/g)].map((match) => match[1]!.replace(/<[\w -]+>/g, "").trim().toLowerCase()).filter(Boolean);
    return quoted.some((phrase) => new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(lesson));
  });
}

/** The section of a skill a lesson is about: the one named when the skill has it, else the one whose title and text
 * share the most words with the lesson, else none. */
export function routeSection(lesson: string, named: string, sections: ReadonlyArray<{ title: string; text: string }>): string | null {
  const exact = sections.find((section) => section.title.trim().toLowerCase() === named.trim().toLowerCase());
  if (exact) return exact.title;
  const words = contentWords(lesson);
  let best: { title: string; score: number } | null = null;
  for (const section of sections) {
    const titleWords = contentWords(section.title);
    let score = 0;
    for (const word of contentWords(`${section.title} ${section.text}`)) if (words.has(word)) score += titleWords.has(word) ? 2 : 1;
    if (score > 0 && (!best || score > best.score)) best = { title: section.title, score };
  }
  return best?.title ?? null;
}
