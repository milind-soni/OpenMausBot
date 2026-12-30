const REF = /\bref=e\d+\]/u;
const BREAK = "… (lines omitted)";

function includeLastSection(lines: string[], limit: number, cost: (line: string) => number, previous?: string): string | null {
  const output = previous ? lines : lines.map(line => line.replace(/^(?:  )+(?=- )/u, indent => indent.slice(indent.length / 2)));
  const protectedRefs = new Set(previous?.match(/\bref=e\d+\]/gu));
  let original = 0;
  let room = limit + 1;
  let head = 0;
  for (; head < lines.length; head++) {
    const line = lines[head]!;
    original += cost(line);
    if (previous ? !protectedRefs.size : original > limit) break;
    if (previous) for (const ref of line.match(/\bref=e\d+\]/gu) ?? []) protectedRefs.delete(ref);
    room -= cost(output[head]!);
  }
  if (!head || room <= 0 || protectedRefs.size) return null;
  room -= cost(BREAK);
  let start = lines.length;
  let spare = 0;
  let found = false;
  for (let i = lines.length - 1; i >= head; i--) {
    const line = output[i]!;
    room -= cost(line);
    if (room < 0) break;
    if (REF.test(line)) found = true;
    if (found && line.startsWith("- ")) {
      start = i;
      spare = room;
    }
  }
  if (start === lines.length) return null;
  while (head < start) {
    spare -= cost(output[head]!);
    if (spare < 0) break;
    head++;
  }
  if (start === head) return output.join("\n");
  return [...output.slice(0, head), BREAK, ...output.slice(start)].join("\n");
}

export function fitSnapshotRefs(tree: string, limit: number, size: (line: string) => number, previous?: string): string | null {
  const total = size(tree);
  if (total <= limit || limit < 500 || tree.length > 2_000_000) return null;
  const lines = tree.split("\n");
  const ranges: Array<{ start: number; end: number; saving: number }> = [];
  let start = 0;
  let used = 0;
  let lateRef = false;
  const cost = (line: string) => size(line) + 1;
  const reserve = cost(BREAK);
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length) {
      const line = lines[i]!;
      used += cost(line);
      if (REF.test(line)) {
        if (used - 1 > limit) lateRef = true;
      } else if (!/^\s*- (?:heading|iframe|Iframe)\b/u.test(line)) continue;
    }
    const end = i - 2;
    if (end - start > 6) {
      const from = start + 2;
      let saving = -reserve;
      for (let at = from; at < end; at++) saving += cost(lines[at]!);
      if (saving > 0) ranges.push({ start: from, end, saving });
    }
    start = i + 1;
  }
  if (!lateRef) return null;
  let needed = total - limit;
  const gaps = new Map<number, number>();
  for (const range of ranges.sort((a, b) => b.saving - a.saving)) {
    let from = range.start;
    while (from + 1 < range.end && range.saving - cost(lines[from]!) >= needed) range.saving -= cost(lines[from++]!);
    gaps.set(from, range.end);
    needed -= range.saving;
    if (needed <= 0) break;
  }
  if (needed > 0) return includeLastSection(lines, limit, cost, previous);
  const kept: string[] = [];
  for (let i = 0; i < lines.length;) {
    const next = gaps.get(i);
    if (next === undefined) kept.push(lines[i++]!);
    else { kept.push(BREAK); i = next; }
  }
  return kept.join("\n");
}
