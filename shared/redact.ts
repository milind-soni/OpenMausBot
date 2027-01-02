import type { MaskedScrubber, MaskedScrubberSource } from "./vault.ts";

// Keeping secrets out of text that crosses a trust boundary: the native
// protocol log, tool titles, activity chips. The log keeps the shape (the
// name, the length) and loses the values.

/** Keep repeated redaction byte-for-byte stable. Persisted payloads can pass
 * through both a content scrub and the store-wide scrub; re-masking our own
 * marker would change its reported length (and any hash over the payload). */
const REDACTION_MARKER = /^«redacted \d+ chars»$/;

export const mask = (value: string) => (REDACTION_MARKER.test(value) ? value : `«redacted ${value.length} chars»`);

/** A value an earlier pass already masked by name (`[hidden]`, `[REDACTED]`, `***`, `…`) or one of our own markers:
 * masking it again would turn the placeholder into a length marker. `***` alone and stars alone are placeholders; a value
 * that merely holds stars (`abc***def`) is still masked. */
const PLACEHOLDER_VALUE = /^(?:«redacted \d+ chars»|\[(?:hidden|redacted)\]|\*{2,}|…)$/i;

// High precision on purpose: a generic "long hex/base64" heuristic would
// rewrite real code in the transcript, so only shapes that are unmistakably
// credentials match.

const KEY_PREFIXES: RegExp[] = [
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // desktop device and model-only credentials
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // anthropic / openai
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // stripe secret and restricted keys
  /\bxai-[A-Za-z0-9_-]{20,}/g, // xai (grok)
  /\bgsk_[A-Za-z0-9]{40,}/g, // groq
  /\bcsk-[A-Za-z0-9]{32,}/g, // cerebras
  /\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}/g, // meta model api
  /\bhf_[A-Za-z0-9]{30,}/g, // hugging face
  /\bpypi-AgE[A-Za-z0-9_-]{82,}/g, // pypi and testpypi api tokens (macaroons)
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // github classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // github fine-grained
  /\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g, // gitlab personal, deploy and runner tokens (routable ones carry .-parts)
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g, // slack
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g, // slack app-level (socket mode) tokens
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // aws access key id, long-term (AKIA) or temporary STS (ASIA)
  /\bAIza[0-9A-Za-z_-]{30,}/g, // google api key
  /\bya29\.[\w.+=/-]{20,}/g, // google oauth access token
  /\bnpm_[A-Za-z0-9]{20,}/g, // npm
  /\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])/g, // notion integration tokens
  /\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/g, // perplexity api keys
  /\bwhsec_[A-Za-z0-9_-]{20,}/g, // webhook secrets, alone or in an automation's address
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // sendgrid api keys
  /\bbak_[A-Za-z0-9_-]{20,}/g, // Bot API keys
  /\bhsk_[A-Za-z0-9_-]{20,}/g, // hindsight cloud api keys
  /\b(?:omp|oms|omw|ommon)_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // embedded platform keys, sessions, worker and monitor keys
];
const KEY_PREFIX_TESTS = KEY_PREFIXES.map((re) => new RegExp(re.source));
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

// A JWT: `eyJ` at a word boundary, then three runs of base64url of 8 or more, joined by dots, ending at a word boundary
// (`/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/`). Found by a scan, not that pattern: the pattern
// read from every `eyJ` in a long run of base64url to the run's end, so its work grew with the square of the text. Every
// `eyJ` in one run reaches the same dot, so a run that fails for one fails for all after it, and the scan moves past it.
const JWT_RUN = /[A-Za-z0-9_-]*/y;
const WORD = /[A-Za-z0-9_]/;
const runEnd = (text: string, from: number) => { JWT_RUN.lastIndex = from; JWT_RUN.test(text); return JWT_RUN.lastIndex; };
/** Each JWT in the text as [start, end), in order. */
function* jwtSpans(text: string): Generator<[number, number]> {
  for (let from = 0; ;) {
    const at = text.indexOf("eyJ", from);
    if (at < 0) return;
    if (at > 0 && WORD.test(text[at - 1]!)) { from = at + 1; continue; }
    const first = runEnd(text, at);
    if (first - at - 3 < 8 || text[first] !== ".") { from = Math.max(first, at + 1); continue; }
    const second = runEnd(text, first + 1);
    if (second - first - 1 < 8 || text[second] !== ".") { from = first; continue; }
    let third = runEnd(text, second + 1);
    // The last part ends at a word boundary: trailing dashes are not part of it.
    while (third > second + 1 && text[third - 1] === "-") third -= 1;
    if (third - second - 1 < 8) { from = first; continue; }
    yield [at, third];
    from = third;
  }
}
// One replacement over one snapshot of the text: a span to mask, or (for a
// private key block) a prebuilt replacement that keeps the BEGIN and END lines.
interface Edit { start: number; end: number; replacement?: string; }

const LINE_BREAK = /\r\n|\n|\r/g;
/** What a masked private key block becomes: its BEGIN line, the mask and its END line. */
type KeyBlock = (begin: string, body: string, end: string) => string;
const shortKeyBlock: KeyBlock = (begin, body, end) => `${begin}\n${mask(body.trim())}\n${end}`;
/** The same with as many line breaks as the key had, so every later line keeps its number. */
const sameLinesKeyBlock: KeyBlock = (begin, body, end) => {
  const breaks = body.match(LINE_BREAK) ?? [];
  return `${begin}${breaks[0] ?? ""}${mask(body.trim())}${breaks.slice(1).join("")}${end}`;
};

/** Value spans of `group` for every match of `re` against one snapshot of the
 * text. Collecting on a snapshot is what keeps overlapping credentials from
 * breaking each other: no pass mutates the text a later pattern reads, so a
 * mask inserted around an inner token can never break the outer pattern. The
 * value is the match's last stretch of value characters (at most a quote or
 * an `@` follows it), so finding it from the end cannot land on the lead.
 * An unclosed value that runs past the end of a known key or JWT only by dots
 * (`--token sk-ant-….`) ends with the key: the dots end the sentence. A value
 * shorter than `minLength` is prose, not a credential. */
function maskEdits(text: string, re: RegExp, group: number, keyEnds?: ReadonlySet<number>, minLength = 1): Edit[] {
  const edits: Edit[] = [];
  re.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(text)); ) {
    const value = m[group] ?? "";
    if (value.length >= minLength && !PLACEHOLDER_VALUE.test(value)) {
      const start = m.index + m[0].lastIndexOf(value);
      let end = start + value.length, bare = end;
      while (bare > start && text[bare - 1] === ".") bare -= 1;
      if (bare < end && end === m.index + m[0].length && keyEnds?.has(bare)) end = bare;
      edits.push({ start, end });
    }
    if (m.index === re.lastIndex) re.lastIndex += 1;
  }
  return edits;
}

function pemEdits(text: string, openEnd: boolean, block: KeyBlock): Edit[] {
  const edits: Edit[] = [];
  for (PEM_BEGIN.lastIndex = 0; ;) {
    const begin = PEM_BEGIN.exec(text);
    if (!begin) break;
    PEM_END.lastIndex = PEM_BEGIN.lastIndex;
    const end = PEM_END.exec(text);
    if (!end) {
      if (openEnd) edits.push({ start: begin.index, end: text.length, replacement: `${begin[0]}\n${mask(text.slice(PEM_BEGIN.lastIndex).trim())}` });
      break;
    }
    edits.push({ start: begin.index, end: PEM_END.lastIndex, replacement: block(begin[0], text.slice(PEM_BEGIN.lastIndex, end.index), end[0]) });
    PEM_BEGIN.lastIndex = PEM_END.lastIndex;
  }
  return edits;
}

/** Merge the edits and apply them in a single pass. Security invariant:
 * overlapping spans are masked as their union, so a wider value (a URL
 * password, an assigned value) holding a known key is masked whole, never just
 * the key inside it. Spans that merely touch still merge. A span that crosses
 * a private key block is cut at the block: only the part before the block is
 * masked, the in-block part is covered by the block's own mask. */
function applyEdits(text: string, edits: Edit[]): string {
  const pem = edits.filter((e) => e.replacement !== undefined);
  // Ordered block intervals + binary search: cutting a span only visits blocks
  // that can actually overlap it instead of scanning every PEM interval, which
  // was O(spans * blocks) and showed up server-wide on TTS requests carrying
  // many complete blocks and many disjoint matches.
  const blockStarts = pem.map((p) => p.start);
  const blockEnds = pem.map((p) => p.end);
  const firstBlockAt = (from: number): number => {
    let lo = 0, hi = blockStarts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (blockEnds[mid] <= from) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const cut = ([start, end]: [number, number]): Array<[number, number]> => {
    const parts: Array<[number, number]> = [];
    let at = start;
    for (let i = firstBlockAt(start); i < blockStarts.length && blockStarts[i] < end; i++) {
      const bs = blockStarts[i], be = blockEnds[i];
      if (be <= at || bs >= end) continue;
      if (bs > at) parts.push([at, Math.min(bs, end)]);
      at = Math.max(at, be);
    }
    if (at < end) parts.push([at, end]);
    return parts;
  };
  // Sorted once, then merged in one pass: keeping the list sorted while adding
  // to it moved every later span for each span added.
  const spans = edits.flatMap((e) => (e.replacement === undefined ? cut([e.start, e.end]) : []));
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let out = "", at = 0;
  for (const e of [...pem, ...merged.map(([start, end]): Edit => ({ start, end }))].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, e.start) + (e.replacement ?? mask(text.slice(e.start, e.end)));
    at = e.end;
  }
  return at === 0 ? text : out + text.slice(at);
}

function redact(text: string, openEnd: boolean, block = shortKeyBlock): string {
  const edits: Edit[] = pemEdits(text, openEnd, block);
  const keyEnds = new Set<number>();
  for (const re of KEY_PREFIXES) for (const e of maskEdits(text, re, 0)) { edits.push(e); keyEnds.add(e.end); }
  for (const [start, end] of jwtSpans(text)) { edits.push({ start, end }); keyEnds.add(end); }
  for (const e of maskEdits(text, BEARER, 2, keyEnds)) edits.push(e);
  for (const e of maskEdits(text, BASIC_AUTH, 2, keyEnds)) edits.push(e);
  for (const re of [KEY_VALUE, KEY_VALUE_QUOTED, KEY_VALUE_QUOTED_SINGLE]) for (const e of maskEdits(text, re, 4, keyEnds, 8)) edits.push(e);
  for (const re of [KEY_SUFFIX_ASSIGNMENT, KEY_SUFFIX_ASSIGNMENT_QUOTED, KEY_SUFFIX_ASSIGNMENT_QUOTED_SINGLE]) for (const e of maskEdits(text, re, 4, keyEnds)) edits.push(e);
  for (const re of [SECRET_FLAG, SECRET_FLAG_QUOTED, SECRET_FLAG_QUOTED_SINGLE]) for (const e of maskEdits(text, re, 3, keyEnds)) edits.push(e);
  for (const e of maskEdits(text, URL_USERINFO, 2, keyEnds)) edits.push(e);
  return applyEdits(text, edits);
}

// A private key block: its BEGIN line, the body up to the first END line after it, and that END line. Found by a scan for
// the same reason as a JWT: a lazy pattern read from every BEGIN with no END to the end of the text. With no END after one
// BEGIN there is none after any later one, so the scan stops.
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;
/** Values that open near the end of a text a caller cut short: no closing token follows, so the complete-match
 * patterns above see nothing and the opening would stand on its own. */
const JWT_TAIL = /\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,2}$/;
/** Eight or more, the same floor `KEY_VALUE` uses: a cut mid-password is a secret, while `host:3000` is a port. */
const URL_USERINFO_TAIL = /(:\/\/(?<=[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)[^\s/:@'"]+:)([^\s/@'"«»]{8,})$/;
/** A quoted value whose closing quote is past the cut. `KEY_VALUE`, `KEY_SUFFIX_ASSIGNMENT` and `SECRET_FLAG` all
 * need that quote, so each has an open-ended form here: `api_key="…`, `SERVICE_KEY="…`, `--token "…`. */
const QUOTED_VALUE = /(["'])([^"'\r\n]{8,})$/;
const KEY_VALUE_TAIL = /(?<![A-Za-z0-9])(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?(\s*[=:]\s*)$/i;
const KEY_SUFFIX_TAIL = /(?:[_-]key)s?\s*=$/i;
const SECRET_FLAG_TAIL = /--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+)$/i;

/** Only shapes that are unmistakably a credential (a provider's key prefix, a private key block), never a name or a
 * placeholder: text holding one is a credential store, not instructions. */
export function holdsCredential(text: string): boolean {
  return PRIVATE_KEY_BLOCK.test(text) || KEY_PREFIX_TESTS.some((re) => re.test(text)) || !jwtSpans(text).next().done;
}
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
/** `Authorization: Basic dXNlcjpwYXNz`: the base64 is `user:password` in the clear. Only after an
 * Authorization header, so prose like "Basic configuration" stays. */
const BASIC_AUTH = /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+/]{4,}={0,2})(?![A-Za-z0-9._~+/=-])/gi;
/** key=value / key: value / key="value" where the key is secret-shaped.
 * The value must be a single token of some length (checked by `maskEdits`); prose after a colon
 * ("password: leave blank…") has spaces and does not match. The quantifier is unbounded (`+`) rather than `{8,}`: a
 * bounded repeat over a multi-megabyte value pushed V8's regexp backtrack stack over the limit.
 *
 * The name before the secret word is not part of the match, only that no letter or digit comes right before the word
 * (`MY_SERVICE_API_KEY`, `x-token`): a match that began at the name read every word boundary in a long run of name
 * characters (a base64url blob, `a-b-c-…`) to the run's end and back, and one 400 KB tool output held the server's only
 * thread about ten seconds, a few MB for minutes. The output is the same: the name is left as it was. */
const KEY_VALUE =
  /(?<![A-Za-z0-9])((?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=@!#$%^:?|-]+)\3/gi;
/** A quoted value may hold spaces and the punctuation an unquoted one stops at. `Authorization` stays out: its scheme
 * word is kept by BASIC_AUTH and BEARER. Double- and single-quoted values have their own patterns with a literal class
 * per quote kind (no backreference lookahead, which overflowed the stack on a multi-megabyte value). */
const KEY_VALUE_QUOTED =
  /(?<![A-Za-z0-9])((?:api[_-]?key|apikey|secret|token|password|passwd|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(")([^"\r\n]+)"/gi;
const KEY_VALUE_QUOTED_SINGLE =
  /(?<![A-Za-z0-9])((?:api[_-]?key|apikey|secret|token|password|passwd|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(')([^'\r\n]+)'/gi;
/** `X_KEY=value`, `xai-key=value`: an assignment to a name that ENDS in key
 * is a credential whatever the value looks like, so no length floor. The
 * separator before `key` is what keeps `hotkey=` and `keyboard=` out. Only the `_key`/`-key` end is matched, after any
 * name character, for the reason KEY_VALUE's name is not. */
const KEY_SUFFIX_ASSIGNMENT = /(?<=[A-Za-z0-9_-])([_-]key)s?(=)(["']?)([A-Za-z0-9._~+/=@!#$%^:?|-]+)\3/gi;
const KEY_SUFFIX_ASSIGNMENT_QUOTED = /(?<=[A-Za-z0-9_-])([_-]key)s?(=)(")([^"\r\n]+)"/gi;
const KEY_SUFFIX_ASSIGNMENT_QUOTED_SINGLE = /(?<=[A-Za-z0-9_-])([_-]key)s?(=)(')([^'\r\n]+)'/gi;
/** `--token abc`, `--password=abc`: the flag names a secret; the value is
 * whatever single token follows, never another flag. */
const SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=@!#$%^:?|-]+)\2/gi;
const SECRET_FLAG_QUOTED = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(")([^"\r\n]+)"/gi;
const SECRET_FLAG_QUOTED_SINGLE = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(')([^'\r\n]+)'/gi;
/** `scheme://user:secret@host` — the password in a URL's userinfo. The pattern starts at `://` and looks back for a
 * scheme letter within 32 characters: V8 (Node 26) skips straight to a literal, while a pattern that starts at the
 * scheme tries up to 32 characters from every letter of the text. */
const URL_USERINFO = /(:\/\/(?<=[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/gi;

// A saved website password has no shape: it is known by value. The server
// registers a scrubber for the values it holds, and every redaction below
// runs it first. Nothing registers one in a client, where this is a no-op.

/** What a held secret becomes wherever it would have appeared. */
export const HELD_SECRET_MASK = "••••••";

type HeldSecretScrubber = (text: string, botId?: string) => string;
const heldSecretScrubbers = new Set<HeldSecretScrubber>();
const heldWordScrubbers = new Set<HeldSecretScrubber>();
const heldSecretDescriptions = new Map<HeldSecretScrubber, { source: MaskedScrubberSource; count(): number }>();

/** Register a scrubber for held secret values; returns its removal. `describe` lists it, by source and count, in the
 * Vault's masked listing. */
export function addHeldSecretScrubber(scrub: HeldSecretScrubber, describe?: { source: MaskedScrubberSource; count(): number }): () => void {
  heldSecretScrubbers.add(scrub);
  if (describe) heldSecretDescriptions.set(scrub, describe);
  return () => { heldSecretScrubbers.delete(scrub); heldSecretDescriptions.delete(scrub); };
}

/** Register a scrubber for words a person chose to mask. It runs after every credential scrubber, so a word that overlaps a
 * held credential cannot break that credential's exact match and leave the rest readable. Returns its removal. */
export function addHeldWordScrubber(scrub: HeldSecretScrubber): () => void {
  heldWordScrubbers.add(scrub);
  return () => { heldWordScrubbers.delete(scrub); };
}

const heldCredentialScreens = new Set<(text: string) => boolean>();

/** Register a check for credentials a person kept out of chat masking: such a value is still a credential, so text that
 * holds one cannot travel in a shared file. Returns its removal. */
export function addHeldCredentialScreen(screen: (text: string) => boolean): () => void {
  heldCredentialScreens.add(screen);
  return () => { heldCredentialScreens.delete(screen); };
}

/** Whether `text` holds a credential, for a gate that refuses a file instead of rewriting it. Custom words are left out:
 * a word a person chose to mask is a preference, not a reason to keep a file from travelling. */
export function holdsHeldCredential(text: string): boolean {
  return scrubHeldCredentials(text) !== text || [...heldCredentialScreens].some((screen) => screen(text));
}

/** Each described scrubber that masks something now, with how many values: never the values. */
export function heldSecretSources(): MaskedScrubber[] {
  return [...heldSecretDescriptions.values()].map(({ source, count }) => ({ source, count: count() })).filter((row) => row.count > 0);
}

let heldSecretMates: (botId: string) => readonly string[] = () => [];

/** Bots that share a bot's browser read the pages each other filled or typed on, so a value held for any of them is
 * masked in that bot's text too. Returns its removal. */
export function setHeldSecretMates(mates: (botId: string) => readonly string[]): () => void {
  heldSecretMates = mates;
  return () => { if (heldSecretMates === mates) heldSecretMates = () => []; };
}

/** Held credentials in `text`, for the bot and for the bots sharing its browser, which read the same pages. `botId` is
 * whose text it is, so a value kept to other bots (and not to a bot sharing its browser) stays as it is; without one,
 * every held value is masked. */
export function scrubHeldCredentials(text: string, botId?: string): string {
  if (!text || heldSecretScrubbers.size === 0) return text;
  const viewers: Array<string | undefined> = botId ? [...new Set([botId, ...heldSecretMates(botId)])] : [undefined];
  let out = text;
  for (const scrub of heldSecretScrubbers) for (const viewer of viewers) out = scrub(out, viewer);
  return out;
}

/** Words a person chose to mask, only for the bots they chose: a bot sharing the browser of a chosen one is not chosen.
 * Without a bot id every word applies, since an unattributed diagnostic that leaks is worse than one masked too much. */
export function scrubHeldWords(text: string, botId?: string): string {
  if (!text || heldWordScrubbers.size === 0) return text;
  let out = text;
  for (const scrub of heldWordScrubbers) out = scrub(out, botId);
  return out;
}

/** Every held value: credentials, then words. Callers that also apply the built-in patterns run the two halves around
 * them instead (`redactSecretsInText`), so a word never splits a token before its pattern can mask it whole. */
export function scrubHeldSecrets(text: string, botId?: string): string {
  return scrubHeldWords(scrubHeldCredentials(text, botId), botId);
}

/** The tails for a text cut short. Run before any inner pattern: masking a JWT-shaped run inside a URL password
 * first would leave the password's own opening as a span the tail cannot cross, so the password would keep a prefix. */
function redactOpenEnds(text: string): string {
  const quoted = text.replace(QUOTED_VALUE, (whole: string, quote: string, value: string, offset: number) => {
    const before = text.slice(0, offset);
    // A quote opens a value only when a secret's name or flag is what it follows; `"Powered by v4.0"` is prose.
    const opensSecret = KEY_VALUE_TAIL.test(before) || KEY_SUFFIX_TAIL.test(before) || SECRET_FLAG_TAIL.test(before);
    return opensSecret ? `${quote}${mask(value)}` : whole;
  });
  return quoted
    .replace(URL_USERINFO_TAIL, (_m, lead: string, secret: string) => `${lead}${mask(secret)}`)
    .replace(JWT_TAIL, (m) => mask(m));
}

function redactCredentialsWhole(text: string, botId: string | undefined, block: KeyBlock): string {
  if (!text) return text;
  const held = scrubHeldCredentials(text, botId);
  return held.length < 8 ? held : redact(held, false, block);
}

function redactWhole(text: string, botId: string | undefined, block: KeyBlock): string {
  // Held credentials first: a short one-time code is still a secret. Words last, so one cannot split a token the patterns mask whole.
  return scrubHeldWords(redactCredentialsWhole(text, botId, block), botId);
}

/** Held credentials plus built-in patterns without user word masking, for streaming callers that keep labels intact while applying `scrubHeldWords` to displayed output. */
export function redactCredentialsInText(text: string, botId?: string): string {
  return redactCredentialsWhole(text, botId, shortKeyBlock);
}

/** Prefix-safe variant of `redactCredentialsInText` that masks unterminated trailing secrets without applying user word masking. */
export function redactCredentialsInPrefix(text: string, botId?: string): string {
  if (!text) return text;
  const held = scrubHeldCredentials(text, botId);
  return held.length < 8 ? held : redact(redactOpenEnds(held), true);
}

export function redactSecretsInText(text: string, botId?: string): string {
  return redactWhole(text, botId, shortKeyBlock);
}

/** `redactSecretsInText` for a caller that shows part of `text` by line number. Mask the whole text with this first and
 * cut it afterwards: a part that starts or ends inside a private key has no BEGIN or END line to know it by. */
export function redactSecretsKeepingLines(text: string, botId?: string): string {
  return redactWhole(text, botId, sameLinesKeyBlock);
}

/** A held value has no shape to redact by, so a caller keeping a prefix of a longer text asks this for each value it
 * knows: the longest prefix of `value` that `text` ends with is masked. A whole value still in the text is already
 * masked by the scrub, and a value the cut left half shown is masked here, whatever its case in the text. The eight
 * floor matches the scrub's own: shorter than that is not treated as a secret anywhere else. */
export function maskValueAtEnd(text: string, value: string): string {
  for (let length = Math.min(value.length, text.length); length >= 8; length -= 1) {
    if (text.endsWith(value.slice(0, length))) return `${text.slice(0, text.length - length)}${HELD_SECRET_MASK}`;
  }
  return text;
}

/** `redactSecretsInText` for a caller that keeps only the first characters of `text`: a secret the cut leaves
 * unterminated (no END line, no closing dot or quote, no `@` after a URL password) is masked up to the cut rather
 * than standing as readable key material. Its outer tails run before the inner patterns for the same reason they
 * exist: an inner mask can hide the `@` or quote the outer one needs to see. */
export function redactSecretsInPrefix(text: string, botId?: string): string {
  return scrubHeldWords(redactCredentialsInPrefix(text, botId), botId);
}

/** Security invariant: a sentence's params are scrubbed like the English they fill, so a secret survives in neither. */
export function redactParams<T extends Record<string, string | number>>(params: T, botId?: string): T {
  return Object.fromEntries(Object.entries(params).map(([name, value]) => [name, typeof value === "string" ? redactSecretsInText(value, botId) : value])) as T;
}
