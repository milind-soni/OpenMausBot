/** Character offsets refer to the original utterance, including its whitespace. */
export function captionCues(text: string) {
  const cues: { start: number; text: string }[] = [];
  const words = new Intl.Segmenter(undefined, { granularity: "word" });
  let start = 0;
  const push = (end: number) => {
    const part = text.slice(start, end).trim();
    if (part) cues.push({ start, text: part });
    start = end;
  };
  for (const { segment, index } of words.segment(text)) {
    if (!segment.trim() || /^\p{P}+$/u.test(segment) || index - start < 18) continue;
    const before = text.slice(start, index).trimEnd();
    if (/(?:^|\s)[A-L]\.$/.test(before)) continue;
    const option = /^[A-L]\.\s/.test(text.slice(index, index + 3));
    const sentence = before.length >= 24 && /[.!?。！？।]$/u.test(before);
    if (option || sentence || index + segment.length - start > 64) push(index);
  }
  push(text.length);
  return (offset: number) => cues.findLast(cue => cue.start <= offset)?.text ?? cues[0]?.text ?? text;
}
