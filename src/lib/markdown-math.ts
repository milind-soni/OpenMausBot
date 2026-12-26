const CURRENCY_DOLLAR = /(?<![$\p{L}\p{N}])(?:R|US|AU|A|CA|C|NZ|HK|SG|S|MX|NT|BZ|Z)\$(?=[ \t ]?\d)/gu;

/**
 * Pandoc's rule: an opening `$` is followed by non-space, a closing `$` is preceded by non-space and not followed by a
 * digit, and the pair stays inside one paragraph.
 */
export function escapeLiteralDollars(text: string): string {
  const display: string[] = [];
  const hidden = text
    .replace(/\$\$[\s\S]*?\$\$/g, (math) => `\u0000OMB_MATH_${display.push(math) - 1}\u0000`)
    .replace(CURRENCY_DOLLAR, (sign) => `${sign.slice(0, -1)}\\$`);
  const literal = new Set<number>();
  const singles: number[] = [];
  for (let i = 0; i < hidden.length; i++) {
    if (hidden[i] === "\\") i++;
    else if (hidden[i] === "$") singles.push(i);
  }
  let open: number | null = null;
  for (const at of singles) {
    if (open !== null) {
      const closes = !/\s/.test(hidden[at - 1]) && !/\d/.test(hidden[at + 1] ?? "")
        && !/\n[ \t]*\r?\n/.test(hidden.slice(open, at));
      if (closes) { open = null; continue; }
      literal.add(open);
    }
    open = /\S/.test(hidden[at + 1] ?? "") ? at : null;
    if (open === null) literal.add(at);
  }
  if (open !== null) literal.add(open);
  let escaped = "";
  for (let i = 0; i < hidden.length; i++) escaped += literal.has(i) ? "\\$" : hidden[i];
  display.forEach((math, index) => {
    escaped = escaped.split(`\u0000OMB_MATH_${index}\u0000`).join(math);
  });
  return escaped;
}

export function formatDisplayMathBlock(prefix: string | undefined, indent: string | undefined, math: string): string {
  const trimmed = math.trim();
  if (prefix !== undefined && indent !== undefined && indent.length > 0) {
    const indentedBody = trimmed
      .split("\n")
      .map((line) => (line.trim().length === 0 ? "" : line.startsWith(indent) ? line : indent + line))
      .join("\n");
    return `${prefix}${indent}$$\n${indentedBody}\n${indent}$$`;
  }
  return `${prefix ?? ""}$$\n${trimmed}\n$$`;
}

const LIST_LABEL = /^[ \t]*[\p{L}\p{N}*_~][\p{L}\p{N}*_~ \t]*[:：](?:\*{1,3}|_{1,3}|~~)?[ \t]*\r?$/mu;
const WORDS = /(?:^|\s)\p{L}{2,}[ \t]+\p{L}/u;
const TRAILING_BLANK = /\n[ \t\r]*\n[ \t]*$/;

function containsProtectedContent(text: string): boolean {
  return text.includes("\u0000OMB_CODE_") || /!\[[^\]\n]*\]\(/.test(text);
}

export function displayMathBoundary(body: string): "block" | "ambiguous" | "multiple" | "words" | undefined {
  if (containsProtectedContent(body)) return "block";
  if (/\n[ \t]*#{1,6}[ \t]|\\\[[\s\S]*?\\\]/.test(body)) return "block";
  const list = /\n[ \t\r]*\n[ \t]*([-*+>]|\d+[.)])[ \t]+/.exec(body);
  if (!list) return;
  const entries = body.slice(list.index + list[0].length).trim();
  if (list[1].length > 1 || /(?:^|\n[ \t]*[-+*>][ \t]+)(?:\*\*|__|~~)|[。！？：:]$/.test(entries)) return "block";
  if (/\[[^\]\n]*\]\(/.test(entries)) return "block";
  const before = body.slice(0, list.index).trimEnd();
  if (LIST_LABEL.test(before)) return "block";
  const items = entries.split(/\n[ \t]*[-+*>][ \t]+/).map((item) => item.trim());
  if (!items.every((item) => /^\p{L}+(?:[ \t]+\p{L}+)*$/u.test(item))) return;
  if (items.length === 1 && /^\p{L}$/u.test(entries)) return;
  if (items.some((item) => /\p{L}{2,}[ \t]+\p{L}{2}/u.test(item))) {
    if (items.length > 1 && /[ \t]/.test(items[items.length - 1])) return "words";
    return "ambiguous";
  }
  if (/[=^]/.test(before)) return "ambiguous";
  if (items.length > 1) return "multiple";
  if (/^\p{L}{2,}$/u.test(entries)) return "ambiguous";
}

function isCompactVariableRun(value: string): boolean {
  if (!/^[A-Za-z]{1,3}$/.test(value)) return false;
  return !/^(?:[A-Z][a-z]{2,}|[A-Z]{3})$/.test(value);
}

function isSumOfCompactVariableRuns(body: string): boolean {
  if (!/^\s*[A-Za-z]\s*(?:\+[ \t]+[A-Za-z]+[ \t]+[A-Za-z]+\s*){2,}$/.test(body)) return false;
  const tokens = body.trim().split(/[+\s]+/);
  if (!tokens.every(isCompactVariableRun)) return false;
  const factors = tokens.slice(1).filter((_token, index) => index % 2 === 0);
  if (factors.length > 1 && factors.every((factor) => /^[A-Z][a-z]$/.test(factor)) && new Set(factors).size > 1) {
    return false;
  }
  return !(factors.length > 1 && factors.every((factor) => /^[A-Z][a-z]+$/.test(factor)) && new Set(factors).size === 1);
}

export function pendingDisplayList(text: string, previous: string): string {
  if (previous && text.startsWith(previous)) {
    const dollar = text.indexOf("$", previous.length);
    if (dollar !== -1 && /^\s*$/.test(text.slice(previous.length, dollar)) && TRAILING_BLANK.test(text.slice(0, dollar))) {
      const suffix = text.slice(dollar).replace(/\r\n?/g, "\n");
      const body = previous.slice(previous.lastIndexOf("$$") + 2);
      if (/^\$\$\s*\S/.test(suffix) && isSumOfCompactVariableRuns(body)) return "";
      if (suffix === "$" || /^\$\$\n{0,2}(?:\p{L}(?:\n\$?)?)?$/u.test(suffix)) return previous;
      const line = /^\$\$\n([^\n$]+)(?:\n\$?)?$/.exec(suffix)?.[1];
      if (line && !/^(?:[-+]|\d+[.)])\s/.test(line)) {
        if (/^[\\(\p{N}.+-]/u.test(line) || /^\p{L}{1,2}\s*(?:$|[^\p{L}\s])/u.test(line)) return previous;
      }
    }
  }
  if (!/[\p{L}\s]$/u.test(text)) return "";
  const start = text.lastIndexOf("$$");
  if (start === -1 || (start > 0 && text[start - 1] !== "\n")) return "";
  const body = text.slice(start + 2);
  if (/[=^_\\]/.test(body)) return "";
  const boundary = displayMathBoundary(body);
  return boundary === "words" || boundary === "multiple" ? text : "";
}

function startsNewDisplay(parts: string[], index: number, boundary: "ambiguous" | "multiple" | "words"): boolean {
  const next = parts[index + 1];
  const after = parts[index + 2];
  if (after === undefined) return false;
  const padded = TRAILING_BLANK.test(parts[index]);
  const proseList = boundary === "words" && !/[=^_\\]/.test(parts[index]) && /\p{L}{3,}|\p{Lu}\p{Ll}/u.test(parts[index]);
  if (!next.trim() || /[.?。！？]$/.test(next.trimEnd())) return false;
  if (/\n[ \t]*(?:#{1,6}|[-*>]|\d+[.)])[ \t]+/.test(next) || LIST_LABEL.test(next)) return false;
  if (displayMathBoundary(next)) return false;
  if (/^#{1,6}[ \t]/.test(after.trimStart()) || LIST_LABEL.test(after)) return true;
  if (!padded) return false;
  const following = parts[index + 3];
  if (following !== undefined && after.trim()) {
    if (containsProtectedContent(following)) return false;
    const trailingOpener = !following.trim() && /^\s*\p{Lu}\p{Ll}+[ \t]+\p{Ll}{2,}/u.test(after);
    const trailingPair = parts[index + 4] !== undefined && parts[index + 5] === undefined
      && /^\r?\n[ \t]*\r?\n/.test(after) && following.trim() && !LIST_LABEL.test(following);
    if (!trailingOpener && !trailingPair) return false;
  }
  if (boundary === "words") return proseList || !/^\p{L}{3,}$/u.test(next.trim());
  if (WORDS.test(next)) return false;
  if (WORDS.test(parts[index]) && /[=^]/.test(next) && !TRAILING_BLANK.test(next)) return true;
  if (!after.trim() && parts[index + 3] !== undefined) return true;
  if (boundary === "multiple" && !after.trim() && !/^\p{L}{2,}$/u.test(next.trim())) return true;
  const plus = /\n[ \t]*\+[ \t]+/.exec(next);
  if (plus) {
    const lead = next.slice(0, plus.index).trim();
    return !!lead && !/[:：]$|^(?:[*_]|~~)|\s/.test(lead) && !TRAILING_BLANK.test(next);
  }
  return /\n[ \t\r]*\n[ \t]*[*/=<>]/.test(next);
}

export function normalizeDisplayDollars(text: string, keepList = false): string {
  const parts = text.split("$$");
  let normalized = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const body = parts[i];
    const following = parts[i + 1];
    const boundary = displayMathBoundary(body);
    const pendingList = keepList && i === parts.length - 2 && (boundary === "words" || boundary === "multiple");
    if (following === undefined || boundary === "block" || pendingList
      || (boundary && startsNewDisplay(parts, i, boundary))) {
      normalized += "\\$\\$" + body;
    } else {
      normalized += "$$" + body + "$$" + following;
      i++;
    }
  }
  return normalized.replace(/(?:(^|\n)([ \t]*))?\$\$([\s\S]*?)\$\$/g, (pair, prefix, indent, math, at, source) => {
    if ((at !== 0 && prefix === undefined) || !/^[ \t]*(?:\r?\n|$)/.test(source.slice(at + pair.length))) return pair;
    if (math.startsWith("\n") && /\n[ \t]*$/.test(math)) return pair;
    return formatDisplayMathBlock(prefix, indent, math);
  });
}
