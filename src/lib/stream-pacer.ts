/** A single delta that adds more than this many characters is a burst worth spreading over frames; anything smaller is
 * drawn as it arrives, with no frame of its own. */
export const PACE_BURST_CHARS = 96;
/** A burst's backlog closes with this time constant, but never slower than MIN_CHARS_PER_SEC. */
const CATCHUP_MS = 90;
const MIN_CHARS_PER_SEC = 140;
/** A frame this long after the last one means the page was in the background: what is waiting shows at once. */
export const PACE_STALE_FRAME_MS = 250;

const SPACE = /[ \n]/;
/** Characters that belong to the one before them, so a cut must never fall just before one. */
const JOINS_PREVIOUS = /^(?:\p{M}|\u200d)/u;
/** Han, kana and CJK punctuation: scripts and marks that run without ASCII spaces, where a reveal may stop just after
 * a character and still read as it grows. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF01-\uFF60]/u;
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;

const codePointLength = (text: string, at: number): number => (text.codePointAt(at)! > 0xffff ? 2 : 1);
/** The offset just after the complete code point at `at` (a lone surrogate counts as one unit). */
const afterCodePoint = (text: string, at: number): number => at + codePointLength(text, at);
/** The offset of the start of the code point that ends at `at`, so a scan never lands inside a surrogate pair. */
const startOfCodePoint = (text: string, at: number): number => {
  const before = text.codePointAt(at - 1);
  return before !== undefined && (before & 0xfc00) === 0xdc00 ? at - 2 : at - 1;
};

/** Whether a reveal may stop just after the CJK character before `at`: a cut here never falls inside an ASCII token,
 * so a provider key or JWT is shown whole or not at all — but it must not land inside an unclosed private-key block,
 * or inside a URL's `user:password` part before its `@` (the shapes a cut at a space can never see, because neither
 * carries a space before it ends). */
function safeCjkCut(text: string, at: number): boolean {
  // The same complete private-key markers the redactor matches: a bare `-----END` does not close a block, so the body
  // stays withheld until the whole `-----END ... PRIVATE KEY-----` line has arrived.
  PEM_BEGIN.lastIndex = 0;
  for (let begin: RegExpExecArray | null; (begin = PEM_BEGIN.exec(text)) !== null && begin.index < at;) {
    PEM_END.lastIndex = begin.index + begin[0].length;
    const end = PEM_END.exec(text);
    if (!end || end.index >= at) return false;
    PEM_BEGIN.lastIndex = PEM_END.lastIndex;
  }
  // A `user:password` is only between the scheme and the first `/`, `?` or `#` (the authority): a port colon there is
  // not a separator once the path has started, so text after it may be cut again.
  const scheme = text.lastIndexOf("://", at - 1);
  if (scheme >= 0) {
    const authority = text.slice(scheme + 3, at);
    if (!/[/?#\s]/.test(authority) && authority.includes(":") && !authority.includes("@")) return false;
  }
  return true;
}

/** Where the words that streamed so far may be cut: just after their last space or line break — or, for scripts that
 * run without spaces, just after their last CJK character when that cut is safe, so a Chinese or Japanese paragraph
 * streams a little at a time instead of waiting for a newline — and all of it once done. */
export function wordBoundary(text: string, done: boolean): number {
  if (done) return text.length;
  const at = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n")) + 1;
  // One scan first: a long space-free run with no CJK in it (a blob, a URL) is not read again one character at a time.
  if (!CJK.test(text.slice(at))) return at;
  // Backwards over complete code points: a cut stays clear of surrogate halves and of marks or joiners that belong to
  // the character before them, and a candidate inside a protected span (an unclosed key block, a URL password) gives
  // way to the last safe candidate before it instead of hiding everything again.
  for (let index = startOfCodePoint(text, text.length); index >= at; index = startOfCodePoint(text, index)) {
    if (!CJK.test(text.slice(index, afterCodePoint(text, index)))) continue;
    const after = afterCodePoint(text, index);
    if (JOINS_PREVIOUS.test(text.slice(after, afterCodePoint(text, after)))) continue;
    if (safeCjkCut(text, after)) return after;
  }
  return at;
}

/** The first cut at or after `from` that falls just after a space or a safe CJK character and before a new character,
 * else `goal`. */
function cutFrom(text: string, from: number, goal: number): number {
  let at = Math.max(1, from);
  if ((text.codePointAt(at - 1)! & 0xfc00) === 0xd800) at += 1; // never start inside a surrogate pair
  for (; at < goal; at = afterCodePoint(text, at)) {
    if (JOINS_PREVIOUS.test(text.slice(at, afterCodePoint(text, at)))) continue;
    const before = text.slice(startOfCodePoint(text, at), at);
    if (SPACE.test(before) || (CJK.test(before) && safeCjkCut(text, at))) return at;
  }
  return goal;
}

/** How much of `text` to show after a frame of `dtMs`, moving from `shown` toward `goal` (a cut `wordBoundary` gave).
 * It only ever stops just after a space or a safe CJK character, so a word, a link, an emoji or a secret token is
 * never split; with no safe cut ahead it shows all. */
export function nextPacedLength(shown: number, text: string, goal: number, dtMs: number): number {
  if (shown >= goal) return goal;
  const dt = Math.min(Math.max(dtMs, 4), 64);
  const step = Math.max(Math.ceil(((goal - shown) * dt) / CATCHUP_MS), Math.ceil((MIN_CHARS_PER_SEC * dt) / 1000));
  return shown + step >= goal ? goal : cutFrom(text, shown + step, goal);
}
