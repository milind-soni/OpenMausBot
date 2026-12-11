/** Markdown a person typed, as the one plain line a sidebar or an OS notification can show. */
export function plainPreviewText(text: string): string {
  // Input can contain the private-use characters reserved for parked fragments.
  const literalMarkers: string[] = [];
  let out = text.replace(/[\uE000-\uE005]/g, (marker) => {
    literalMarkers.push(marker);
    return `\uE004${literalMarkers.length - 1}\uE005`;
  });
  const escaped: string[] = [];
  out = out.replace(/\r\n?/g, "\n").replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, (_match, char: string) => {
    escaped.push(char);
    return `\uE000${escaped.length - 1}\uE001`;
  });
  const code: string[] = [];
  const park = (body: string) => {
    const expanded = body.replace(/\uE002(\d+)\uE003/g, (_match, index: string) => code[Number(index)] ?? "");
    code.push(expanded.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => `\\${escaped[Number(index)] ?? ""}`));
    return `\uE002${code.length - 1}\uE003`;
  };
  // (a closing fence is the same character, at least as long as the opening)
  out = out.replace(/^[ \t]*((`|~)\2{2,})[^\n]*(?:\n([\s\S]*?))?(?:\n[ \t]*\1\2*[ \t]*(?=\n|$(?![\s\S]))|$(?![\s\S]))/gm, (_block, _fence: string, _char: string, body: string | undefined) => `\n${park(body ?? "")}\n`);
  out = parkInlineCode(out, park);
  out = out.replace(/!\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g, "$1");
  out = out.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  out = out.replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1");
  out = out.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  out = out.replace(/^[ \t]{0,3}\[[^\]]+\]:[ \t]+\S+.*$/gm, "");
  out = out.replace(/<((?:https?|mailto):[^>\s]+)>/gi, "$1");
  out = out.replace(/<br\s*\/?>/gi, " ");
  out = out.replace(/<\/?(?:b|strong|i|em|u|s|del|ins|mark|code|kbd|sub|sup|small|span|p|div)\b[^>]*>/gi, "");
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]*$/gm, "");
  out = out.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
  // A rule, before a list marker can eat its first dash: `- - -` is one rule, not a list of two dashes.
  out = out.replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, "");
  // A Setext heading's underline (`Report` over `======`, `--` under it) is no word of the line.
  out = out.replace(/^[ \t]{0,3}(?:=+|-+)[ \t]*$/gm, "");
  out = out.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");
  out = out.replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, "");
  out = out.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_row, cells: string) => cells.split("|").map((cell) => cell.trim()).filter(Boolean).join(" "));
  // Underscores inside a word (snake_case) and a lone * (2 * 3) are not emphasis.
  out = out.replace(/(\*{1,3})(?=\S)([\s\S]*?\S)\1/gu, "$2");
  out = out.replace(/(_{1,3})(?=\S)([\s\S]*?\S)\1(?![\p{L}\p{N}])/gu, (match, _marks: string, inner: string, offset: number, whole: string) => {
    if (/(?:\p{L}|\p{N})$/u.test(whole.slice(0, offset))) return match;
    return inner;
  });
  out = out.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1");
  out = out.replace(/\*\*+|`{3,}|~~/g, "");
  out = out.replace(/\uE002(\d+)\uE003/g, (_match, index: string) => code[Number(index)] ?? "");
  out = out.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => escaped[Number(index)] ?? "");
  out = out.replace(/\uE004(\d+)\uE005/g, (_match, index: string) => literalMarkers[Number(index)] ?? "");
  return out.replace(/\s+/g, " ").trim();
}

function parkInlineCode(text: string, park: (body: string) => string): string {
  const runs: { start: number; length: number; next: number | undefined }[] = [];
  const lastByLength = new Map<number, number>();
  for (const match of text.matchAll(/`+/g)) {
    const length = match[0].length;
    const previous = lastByLength.get(length);
    if (previous !== undefined) runs[previous]!.next = runs.length;
    lastByLength.set(length, runs.length);
    runs.push({ start: match.index, length, next: undefined });
  }
  // Each run already knows its next equal-length closer; unmatched runs never rescan the suffix.
  const parts: string[] = [];
  let consumed = 0;
  for (let index = 0; index < runs.length; index += 1) {
    const opener = runs[index]!;
    if (opener.next === undefined) continue;
    const closer = runs[opener.next]!;
    parts.push(text.slice(consumed, opener.start), park(text.slice(opener.start + opener.length, closer.start)));
    consumed = closer.start + closer.length;
    index = opener.next;
  }
  parts.push(text.slice(consumed));
  return parts.join("");
}
