const words = (text: string) => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Follows a line as it is read, phrase by phrase: words it holds more than once count where the reading is. */
export function followReading(line: string) {
  let phrase: string | undefined;
  let end = 0;
  let heard = "";
  return {
    reached(next: string | undefined) {
      if (!next || next === phrase) return;
      phrase = next;
      const at = line.indexOf(next, end);
      if (at >= 0) end = at + next.length;
      heard = at < 0 ? next : line.slice(0, end);
    },
    /** The line up to and including the phrase being read. */
    heard: () => heard,
  };
}

/** Nothing but words of the phrase being read: more likely the speakers than the person. */
export function echoes(said: string, phrase: string | undefined): boolean {
  const played = new Set(words(phrase ?? ""));
  const heard = words(said);
  return heard.length > 0 && heard.every((word) => played.has(word));
}
