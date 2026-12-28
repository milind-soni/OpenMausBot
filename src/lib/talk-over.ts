const words = (text: string): string[] => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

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

/** Nothing but words of the phrase being read, in its order: more likely the speakers than the person. The microphone
 * may miss some of them. */
export function echoes(said: string, phrase: string | undefined): boolean {
  const played = words(phrase ?? "");
  const heard = words(said);
  let from = 0;
  return heard.length > 0 && heard.every((word) => {
    const at = played.indexOf(word, from);
    from = at + 1;
    return at >= 0;
  });
}
