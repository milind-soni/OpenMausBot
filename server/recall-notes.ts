import { hasCjk } from "./cjk-search.ts";
import { factIdentity, foldForMatch, isExpired, isRetired, lastChanged, parseMemoryEntries } from "./memory-entries.ts";
import { recallTerms, recallWords } from "./message-db.ts";
import { archiveFiles } from "./workspace.ts";

export function sameWord(term: string, word: string): boolean {
  if (term === word) return true;
  if (hasCjk(term)) return word.includes(term);
  if (!/^\p{L}{4,}$/u.test(term) || word.length < 4) return false;
  const stem = term.length > 4 && term.endsWith("s") && !term.endsWith("ss") ? term.slice(0, -1) : term;
  return word.startsWith(stem) || (stem.startsWith(word) && stem.length - word.length <= 3);
}

export interface DatedNote {
  file: string;
  /** When it last changed: a replace keeps the first date and adds an updated mark. */
  date: string;
  until: string | null;
  body: string;
  /** The body and any indented lines under it. */
  text: string;
}

export interface NoteIndex {
  notes: DatedNote[];
  postings: Map<string, number[]>;
}

export interface NoteMatch {
  note: DatedNote;
  matched: number[];
  tokens: string[];
  /** The weight of the message words it holds. */
  score: number;
}

const SNIPPET_CHARS = 280;
const COVERAGE = 0.5;
const RARE_SHARE = 0.1;
const INDEXED_BOTS = 64;

const foldPossessive = (word: string) => word.replace(/'s$/u, "");

/** Every word split as plainly as it can be, plus the tokens recallTerms makes of a message ("c++", "west-1", "v2.1"). */
function noteWords(text: string): string[] {
  const folded = foldForMatch(text);
  const plain = folded.split(/[^\p{L}\p{N}']+/u).map((word) => foldPossessive(word.replace(/^'+|'+$/g, "")));
  return [...plain, ...recallWords(folded).words.map(foldPossessive)].filter((word) => word.length >= 2 || /\d/.test(word));
}

/** A note's words in order, each CJK character on its own; "Avery's" as "Avery". */
function slotTokens(text: string): string[] {
  const spaced = foldForMatch(text).replace(/([\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])/gu, " $1 ");
  return (spaced.match(/[\p{L}\p{N}']+/gu) ?? []).map((token) => foldPossessive(token.replace(/^'+|'+$/g, "")));
}

const CJK_CHAR = /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]$/u;

/** How many words two notes open with alike, a CJK word counted as about two characters. */
function sharedOpening(a: readonly string[], b: readonly string[]): number {
  let words = 0;
  let chars = 0;
  for (let at = 0; at < Math.min(a.length, b.length) && a[at] === b[at]; at += 1) {
    if (CJK_CHAR.test(a[at]!)) chars += 1;
    else words += 1;
  }
  return words + Math.ceil(chars / 2);
}

/** A message's words with "Avery's", "Avery’s" and "Avery" as one. */
export function noteTerms(query: string): string[] {
  return [...new Set(recallTerms(query).map((term) => foldPossessive(term.replace(/[‘’ʼ]/g, "'"))))];
}

/** Live dated entries only: struck and retired ones never come back. */
export function indexNotes(files: ReadonlyArray<{ name: string; text: string }>): NoteIndex {
  const notes: DatedNote[] = [];
  const postings = new Map<string, number[]>();
  for (const file of files) {
    const lines = file.text.split("\n");
    for (const entry of parseMemoryEntries(file.text)) {
      if (entry.struck || isRetired(entry)) continue;
      const more = lines.slice(entry.line + 1, entry.end).map((line) => line.trim()).filter(Boolean);
      const note = { file: file.name, date: lastChanged(entry), until: entry.until, body: entry.body, text: [entry.body, ...more].join("\n") };
      for (const word of new Set(noteWords(note.text))) {
        const ids = postings.get(word);
        if (ids) ids.push(notes.length);
        else postings.set(word, [notes.length]);
      }
      notes.push(note);
    }
  }
  return { notes, postings };
}

const archiveIndexes = new Map<string, NoteIndex & { stamp: string }>();

export function invalidateArchive(botId: string) {
  archiveIndexes.delete(botId);
}

export function cachedArchiveBots(): string[] {
  return [...archiveIndexes.keys()];
}

/** Rebuilt only when an archive file changes, so a turn costs one stat per file. */
export function archiveIndex(botId: string): NoteIndex | null {
  const files = archiveFiles(botId);
  if (!files.length) {
    archiveIndexes.delete(botId);
    return null;
  }
  const stamp = files.map((file) => `${file.name}:${file.stamp}`).join("|");
  const cached = archiveIndexes.get(botId);
  if (cached?.stamp === stamp) return cached;
  const index = { stamp, ...indexNotes(files.flatMap((file) => {
    const text = file.read();
    return text ? [{ name: file.name, text }] : [];
  })) };
  archiveIndexes.delete(botId);
  if (!files.every((file) => file.settled)) return index;
  if (archiveIndexes.size >= INDEXED_BOTS) archiveIndexes.delete(archiveIndexes.keys().next().value!);
  archiveIndexes.set(botId, index);
  return index;
}

function holding(term: string, index: NoteIndex): number[] {
  if (hasCjk(term)) return index.notes.flatMap((note, id) => (note.text.includes(term) ? [id] : []));
  if (!/^\p{L}{4,}$/u.test(term)) return index.postings.get(term) ?? [];
  const ids = new Set<number>();
  for (const [word, list] of index.postings) if (sameWord(term, word)) for (const id of list) ids.add(id);
  return [...ids];
}

function termsIn(terms: readonly string[], text: string): number[] {
  const words = noteWords(text);
  return terms.flatMap((term, at) => ((hasCjk(term) ? text.includes(term) : words.some((word) => sameWord(term, word))) ? [at] : []));
}

const covers = (newer: readonly number[], older: readonly number[]) => older.every((term) => newer.includes(term));
/** "Avery lives in", "Office is in", "Project Heron ships on": the subject and what is said of it. */
const SAME_SLOT_OPENING = 3;

/** `newer` replaces `older` when it holds every message word `older` matched and both open with the same three words,
 * so they say the same thing of the same subject and differ only in the value: "Avery lives in Ghent now" replaces
 * "Avery lives in Porto"; "Bruno lives in Porto" and "Project Heron uses Postgres" replace nothing of Avery's or of
 * "Project Heron ships Friday". */
export function replaces(newer: Pick<NoteMatch, "matched" | "tokens">, older: Pick<NoteMatch, "matched" | "tokens">): boolean {
  return covers(newer.matched, older.matched) && sharedOpening(newer.tokens, older.tokens) >= SAME_SLOT_OPENING;
}

/** An entry answers the message when it holds two of its words (or its only one), one of them held by at most a tenth of
 * the entries (at most two in an archive of twenty or fewer), and
 * at least half the weight of the message's words, each weighted by how few entries hold it (a word none holds weighs
 * most). An entry is left out when a newer one, here or in `notebook` (MEMORY.md, every layer the turn reads), replaces it,
 * or when `notebook` holds it struck. Null when no entry answers; empty when every one that does was replaced. The ones holding the most message weight first, then the newest. */
export function matchNotes(index: NoteIndex, terms: readonly string[], notebook: () => string, today: string, limit: number): NoteMatch[] | null {
  const live = (note: DatedNote) => note.until === null || note.until >= today;
  const total = index.notes.filter(live).length;
  if (!total || !terms.length) return null;
  const holders = terms.map((term) => holding(term, index).filter((id) => live(index.notes[id]!)));
  const weight = holders.map((ids) => Math.log(1 + total / Math.max(1, ids.length)));
  const allWeight = weight.reduce((sum, w) => sum + w, 0);
  const rare = Math.max(2, total * RARE_SHARE);
  const needed = Math.min(2, terms.length);
  const answers = (matched: readonly number[]) => matched.length >= needed
    && matched.some((term) => holders[term]!.length > 0 && holders[term]!.length <= rare)
    && matched.reduce((sum, term) => sum + weight[term]!, 0) >= COVERAGE * allWeight;
  const byNote = new Map<number, number[]>();
  holders.forEach((ids, term) => { for (const id of ids) byNote.set(id, [...byNote.get(id) ?? [], term]); });
  const found = [...byNote].filter(([, matched]) => answers(matched))
    .map(([id, matched]) => ({ id, note: index.notes[id]!, matched, tokens: slotTokens(index.notes[id]!.text), score: matched.reduce((sum, term) => sum + weight[term]!, 0) }))
    .sort((a, b) => b.note.date.localeCompare(a.note.date) || b.id - a.id);
  if (!found.length) return null;
  const text = notebook();
  const lines = text.split("\n");
  const entries = parseMemoryEntries(text);
  const struck = new Set(entries.filter((entry) => entry.struck).map((entry) => factIdentity(entry.body)));
  const current = entries.filter((entry) => !entry.struck && !isExpired(entry, today)).map((entry) => {
    const body = [entry.body, ...lines.slice(entry.line + 1, entry.end)].join("\n");
    return { date: lastChanged(entry), matched: termsIn(terms, body), tokens: slotTokens(body) };
  }).filter(({ matched }) => answers(matched));
  const newer = (a: (typeof found)[number], b: (typeof found)[number]) => a.note.date > b.note.date || (a.note.date === b.note.date && a.id > b.id);
  return found.filter((hit) => !struck.has(factIdentity(hit.note.body))
      && !found.some((other) => newer(other, hit) && replaces(other, hit))
      && !current.some((entry) => entry.date >= hit.note.date && replaces(entry, hit)))
    .sort((a, b) => b.score - a.score || b.note.date.localeCompare(a.note.date) || b.id - a.id)
    .slice(0, limit)
    .map(({ note, matched, tokens, score }) => ({ note, matched, tokens, score }));
}

export function recallSlice(text: string, start: number, end: number): string {
  const splitsPair = (at: number) => (text.codePointAt(at - 1) ?? 0) > 0xffff;
  return text.slice(splitsPair(start) ? start + 1 : start, splitsPair(end) ? end - 1 : end);
}

export function noteSnippet(text: string, terms: readonly string[]): string {
  if (text.length <= SNIPPET_CHARS) return text;
  const folded = text.toLowerCase();
  const first = Math.min(...terms.map((term) => folded.indexOf(term.slice(0, 4))).filter((at) => at >= 0), text.length);
  const start = Math.max(0, Math.min(first - 40, text.length - SNIPPET_CHARS));
  const end = start + SNIPPET_CHARS;
  return `${start ? "…" : ""}${recallSlice(text, start, end).trim()}${end < text.length ? "…" : ""}`;
}
