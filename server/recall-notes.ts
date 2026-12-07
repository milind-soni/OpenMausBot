import { hasCjk } from "./cjk-search.ts";
import { factIdentity, foldForMatch, isExpired, isRetired, parseMemoryEntries } from "./memory-entries.ts";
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
  words: Set<string>;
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
  return [...plain, ...contentWords(folded)].filter((word) => word.length >= 2 || /\d/.test(word));
}

/** The words that say what a note is about: no stop words, and "Avery's" as "Avery". */
function contentWords(text: string): string[] {
  return recallWords(foldForMatch(text)).words.map(foldPossessive);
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
      const note = { file: file.name, date: entry.date, until: entry.until, body: entry.body, text: [entry.body, ...more].join("\n") };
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
const OVERLAP = 0.5;

/** `newer` replaces `older` when it holds every message word `older` matched and the two share at least half the content
 * words of the shorter: "Avery lives in Ghent now" replaces "Avery lives in Porto", "Heron uses PostgreSQL 16" leaves
 * "Heron ships on May 9" alone. */
export function replaces(newer: Pick<NoteMatch, "matched" | "words">, older: Pick<NoteMatch, "matched" | "words">): boolean {
  if (!covers(newer.matched, older.matched)) return false;
  const shared = [...older.words].filter((word) => newer.words.has(word)).length;
  return shared >= OVERLAP * Math.min(newer.words.size, older.words.size);
}

/** An entry answers the message when it holds two of its words (or its only one), one of them rare among the entries, and
 * at least half the weight of the message's words, each weighted by how few entries hold it (a word none holds weighs
 * most). An entry is left out when a newer one, here or in `notebook` (MEMORY.md, every layer the turn reads), replaces it,
 * or when `notebook` holds it struck. Null when no entry answers; empty when every one that does was replaced. Newest first. */
export function matchNotes(index: NoteIndex, terms: readonly string[], notebook: () => string, today: string, limit: number): NoteMatch[] | null {
  const live = (note: DatedNote) => note.until === null || note.until >= today;
  const total = index.notes.filter(live).length;
  if (!total || !terms.length) return null;
  const holders = terms.map((term) => holding(term, index).filter((id) => live(index.notes[id]!)));
  const weight = holders.map((ids) => Math.log(1 + total / Math.max(1, ids.length)));
  const allWeight = weight.reduce((sum, w) => sum + w, 0);
  const rare = Math.max(5, total * RARE_SHARE);
  const needed = Math.min(2, terms.length);
  const answers = (matched: readonly number[]) => matched.length >= needed
    && matched.some((term) => holders[term]!.length > 0 && holders[term]!.length <= rare)
    && matched.reduce((sum, term) => sum + weight[term]!, 0) >= COVERAGE * allWeight;
  const byNote = new Map<number, number[]>();
  holders.forEach((ids, term) => { for (const id of ids) byNote.set(id, [...byNote.get(id) ?? [], term]); });
  const found = [...byNote].filter(([, matched]) => answers(matched))
    .map(([id, matched]) => ({ id, note: index.notes[id]!, matched, words: new Set(contentWords(index.notes[id]!.text)) }))
    .sort((a, b) => b.note.date.localeCompare(a.note.date) || b.id - a.id);
  if (!found.length) return null;
  const text = notebook();
  const lines = text.split("\n");
  const entries = parseMemoryEntries(text);
  const struck = new Set(entries.filter((entry) => entry.struck).map((entry) => factIdentity(entry.body)));
  const current = entries.filter((entry) => !entry.struck && !isExpired(entry, today)).map((entry) => {
    const body = [entry.body, ...lines.slice(entry.line + 1, entry.end)].join("\n");
    return { date: entry.date, matched: termsIn(terms, body), words: new Set(contentWords(body)) };
  }).filter(({ matched }) => answers(matched));
  const newer = (a: (typeof found)[number], b: (typeof found)[number]) => a.note.date > b.note.date || (a.note.date === b.note.date && a.id > b.id);
  return found.filter((hit) => !struck.has(factIdentity(hit.note.body))
      && !found.some((other) => newer(other, hit) && replaces(other, hit))
      && !current.some((entry) => entry.date >= hit.note.date && replaces(entry, hit)))
    .slice(0, limit)
    .map(({ note, matched, words }) => ({ note, matched, words }));
}

export function noteSnippet(text: string, terms: readonly string[]): string {
  if (text.length <= SNIPPET_CHARS) return text;
  const folded = text.toLowerCase();
  const first = Math.min(...terms.map((term) => folded.indexOf(term.slice(0, 4))).filter((at) => at >= 0), text.length);
  const start = Math.max(0, Math.min(first - 40, text.length - SNIPPET_CHARS));
  const end = start + SNIPPET_CHARS;
  return `${start ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}
