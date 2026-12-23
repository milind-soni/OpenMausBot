const LINE_BREAK = /[\n\r\u2028\u2029\u0085\v\f]/;

/** A note's text as one prompt line: a note with a line break is quoted, so it cannot start another `- ` entry or fake the
 * end marker. */
export function noteLine(detail: string): string {
  if (!LINE_BREAK.test(detail)) return detail;
  return JSON.stringify(detail).replace(/\u0085/g, "\\u0085").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}
