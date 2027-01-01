const linesOf = (text: string): string[] => (text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/));

/** For each line of `base`, the line of `next` that is still the same one, or -1. */
function keptLines(base: readonly string[], next: readonly string[]): number[] {
  const kept = base.map(() => -1);
  let start = 0;
  while (start < base.length && start < next.length && base[start] === next[start]) {
    kept[start] = start;
    start += 1;
  }
  let baseEnd = base.length;
  let nextEnd = next.length;
  while (baseEnd > start && nextEnd > start && base[baseEnd - 1] === next[nextEnd - 1]) kept[--baseEnd] = --nextEnd;
  const width = nextEnd - start + 1;
  const common = new Uint32Array((baseEnd - start + 1) * width);
  const at = (b: number, n: number) => (b - start) * width + (n - start);
  for (let b = baseEnd - 1; b >= start; b -= 1) {
    for (let n = nextEnd - 1; n >= start; n -= 1) {
      common[at(b, n)] = base[b] === next[n] ? common[at(b + 1, n + 1)]! + 1 : Math.max(common[at(b + 1, n)]!, common[at(b, n + 1)]!);
    }
  }
  for (let b = start, n = start; b < baseEnd && n < nextEnd;) {
    if (base[b] === next[n]) kept[b++] = n++;
    else if (common[at(b + 1, n)]! >= common[at(b, n + 1)]!) b += 1;
    else n += 1;
  }
  return kept;
}

export interface MergedNotes {
  text: string;
  /** Where a caret at this offset of `mine` belongs in `text`. */
  move(offset: number): number;
}

/** Two edits of the same notes as one: every line either side added or rewrote stays, and a line either side removed
 * goes. A line both rewrote is kept in both versions. */
export function mergeNotes(base: string, mine: string, theirs: string): MergedNotes {
  const baseLines = linesOf(base);
  const mineLines = linesOf(mine);
  const theirLines = linesOf(theirs);
  const mineSide = { lines: mineLines, kept: keptLines(baseLines, mineLines), next: 0 };
  const theirSide = { lines: theirLines, kept: keptLines(baseLines, theirLines), next: 0 };
  /** The lines this side has between here and its next unchanged one. */
  const added = (side: typeof mineSide, line: number): Array<{ text: string; from: number }> => {
    const end = side.kept.slice(line).find((kept) => kept >= 0) ?? side.lines.length;
    const from = side.next;
    side.next = Math.max(from, end);
    return side.lines.slice(from, end).map((text, index) => ({ text, from: from + index }));
  };
  const merged: string[] = [];
  const mineAt: number[] = [];
  for (let line = 0; line <= baseLines.length; line += 1) {
    const theirNew = added(theirSide, line);
    const mineNew = added(mineSide, line);
    const inMine = keptLines(theirNew.map(({ text }) => text), mineNew.map(({ text }) => text));
    let written = 0;
    const writeMine = (end: number) => {
      for (const { text, from } of mineNew.slice(written, end)) mineAt[from] = merged.push(text) - 1;
      written = end;
    };
    theirNew.forEach(({ text }, index) => {
      const same = inMine[index]!;
      if (same < 0) return void merged.push(text);
      writeMine(same + 1);
    });
    writeMine(mineNew.length);
    const keptInMine = mineSide.kept[line] ?? -1;
    const keptInTheirs = theirSide.kept[line] ?? -1;
    if (keptInMine >= 0) {
      mineAt[keptInMine] = merged.length;
      mineSide.next = keptInMine + 1;
    }
    if (keptInTheirs >= 0) theirSide.next = keptInTheirs + 1;
    if (keptInMine >= 0 && keptInTheirs >= 0) merged.push(baseLines[line]!);
  }
  const endsInMine = merged.length > 0 && mineAt.at(-1) === merged.length - 1;
  const text = merged.join("\n") + (merged.length && (!endsInMine || mine.endsWith("\n")) ? "\n" : "");
  return {
    text,
    move(offset) {
      const before = mine.slice(0, offset).split("\n");
      const line = before.length - 1;
      const target = mineAt[line];
      if (target === undefined || line >= mineLines.length) return text.length;
      const start = merged.slice(0, target).reduce((sum, one) => sum + one.length + 1, 0);
      return Math.min(text.length, start + (merged[target] === mineLines[line] ? before[line]!.length : 0));
    },
  };
}
