/** The line a routine's lasting rules sit under, at the end of its instructions. English, as the engine and the form both read it. */
export const STANDING_HEADING = "Rules for every run:";

const HEADING = /^\s*(?:#+\s*)?\**rules for every run:?\**\s*$/i;
const BULLET = /^[-*•] ?([\s\S]*)$/;

/** A routine's instructions are one text for the engine. Where they end with the heading and bullets under it, the
 * bullets are the person's lasting rules and the rest is the body: the form shows the two apart. Anything else under
 * the heading leaves the text whole, so nothing in it is ever hidden. */
export function splitStanding(prompt: string): { body: string; rules: string[] } {
  const lines = prompt.split("\n");
  const at = lines.findLastIndex((line) => HEADING.test(line));
  const under = at < 0 ? [] : lines.slice(at + 1).filter((line) => line.trim());
  if (!under.length || under.some((line) => !BULLET.test(line))) return { body: prompt, rules: [] };
  return { body: lines.slice(0, at).join("\n").replace(/\n$/, ""), rules: under.map((line) => BULLET.exec(line)![1]!) };
}

/** `splitStanding` back to one text: what it took apart comes back as it was, a trailing space the person is typing included. */
export function joinStanding(body: string, rules: readonly string[]): string {
  if (rules.length === 0) return body;
  return `${body}\n\n${STANDING_HEADING}\n${rules.map((rule) => `- ${rule.replace(/\s*\n\s*/g, " ")}`).join("\n")}`;
}
