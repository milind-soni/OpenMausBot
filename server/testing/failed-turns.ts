/** Why each failed turn among these chat lines failed. A failed turn adds lines to its chat as an answered one does. */
export function failedTurns(lines: readonly object[]): string[] {
  return lines.flatMap((line) => (line as { digest?: { error?: string } }).digest?.error ?? []);
}
