const PREFIX = /^\s*([a-l]|\d{1,2})(?:[.):-]\s+|\)\s*)(?=\S)/i;

const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

/** The same short labels in the call, in the spoken list and when matching a spoken letter: the choice's own letter or
 * number where no other choice has it, else a letter none of them uses. */
export function meetingChoices(labels: readonly string[]): Array<{ key: string; text: string }> {
  const prefixes = labels.map((label) => PREFIX.exec(label));
  const keys = prefixes.map((prefix) => prefix?.[1]!.toUpperCase());
  const own = keys.map((key) => key && keys.indexOf(key) === keys.lastIndexOf(key) ? key : undefined);
  const taken = new Set(own);
  const spare = (index: number): string => {
    const key = [LETTERS[index]!, ...LETTERS].find((letter) => !taken.has(letter))!;
    taken.add(key);
    return key;
  };
  return labels.map((label, i) => ({ key: own[i] ?? spare(i), text: label.slice(prefixes[i]?.[0].length ?? 0) }));
}
