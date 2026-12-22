const words = (text: string) => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The line up to and including the phrase being read when it was cut off. */
export function heardSoFar(line: string, phrase: string | undefined): string {
  if (!phrase) return "";
  const at = line.indexOf(phrase);
  return at < 0 ? phrase : line.slice(0, at + phrase.length);
}

/** Nothing but words of the phrase being read: more likely the speakers than the person. */
export function echoes(said: string, phrase: string | undefined): boolean {
  const played = new Set(words(phrase ?? ""));
  const heard = words(said);
  return heard.length > 0 && heard.every((word) => played.has(word));
}
