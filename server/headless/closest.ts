/** How many slips turn one word into the other: a letter left out, added or changed, or two swapped. */
export function slips(a: string, b: string): number {
  let earlier: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const changed = row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? earlier[j - 2]! + 1 : Infinity;
      next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, changed, swapped);
    }
    earlier = row;
    row = next;
  }
  return row[b.length]!;
}

const MOST = 3;
const allowed = (length: number): number => (length < 5 ? 1 : length < 9 ? 2 : 3);

/** The names a typed one was most likely meant to be: the ones it starts, else the ones fewest slips away. */
export function closest(typed: string, names: Iterable<string>): string[] {
  const wanted = typed.trim().toLowerCase();
  if (wanted.length < 2) return [];
  const all = [...new Set(names)].filter(Boolean);
  const begun = wanted.length > 2 ? all.filter((name) => name.toLowerCase().startsWith(wanted)) : [];
  if (begun.length) return begun.length > MOST ? [] : begun;
  const near = all.map((name) => ({ name, far: slips(wanted, name.toLowerCase()) })).filter(({ far }) => far <= allowed(wanted.length));
  const least = Math.min(...near.map(({ far }) => far));
  return near.filter(({ far }) => far === least).slice(0, MOST).map(({ name }) => name);
}

/** The hint for a name there is not: what was probably meant, then `otherwise`, which says where the names are. */
export function didYouMean(typed: string, names: Iterable<string>, otherwise: string, written: (name: string) => string = (name) => name): string {
  const near = closest(typed, names);
  return near.length ? `did you mean ${near.map(written).join(" or ")}? ${otherwise}` : otherwise;
}
