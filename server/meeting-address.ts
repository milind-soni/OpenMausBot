/** Read direct addresses and assignment clauses across the entire spoken turn. */
export type MeetingAddress =
  | { kind: "named"; botIds: string[]; idleIds?: string[]; parts?: Map<string, string[]>; missing?: string[] }
  | { kind: "greeting" }
  | { kind: "round"; teamIntro?: boolean }
  | { kind: "open" }
  | { kind: "ambiguous"; name: string }
  | { kind: "nobody" };

type Word = { text: string; start: number; end: number };
type Member = { id: string; name: string };
type Name = { parts: string[]; members: Member[] };

const WORD = /[\p{L}\p{M}\p{N}_'’-]+/gu;
const FILLERS = new Set(["hey", "hi", "hello", "ok", "okay", "so", "and", "now", "um", "umm", "uh", "er", "well", "alright", "then", "yeah", "yes", "right", "great", "good", "cool"]);
const TRAILING_FILLERS = new Set(["please", "thanks", "now", "then"]);
const COURTESY = new Set(["thanks", "thank", "you", "bye", "goodbye", "cheers", "great", "good", "nice", "cool", "ok", "okay", "all", "right", "alright", "that's", "that", "it", "for", "now", "much", "so", "very", "job", "work", "done", "well"]);
const PREPOSITIONS = new Set(["to", "for", "with", "from", "about", "of", "by", "at", "and", "or", "than", "like", "on", "in"]);
/** A request to hear from everyone, wherever it is said. */
const ROUND_ANYWHERE = [["one", "by", "one"], ["each", "of", "you"], ["go", "around"], ["go", "round"], ["one", "at", "a", "time"], ["around", "the", "table"], ["round", "the", "table"], ["around", "the", "room"], ["round", "the", "room"]];
/** Everyone addressed by name: only where a name would go, so "I told everyone" stays an ordinary line. */
const ROUND_VOCATIVE = [["everyone"], ["everybody"], ["all", "of", "you"], ["you", "all"], ["y'all"], ["team"], ["folks"], ["guys"]];

const fold = (text: string) => text.toLocaleLowerCase().replace(/’/g, "'");

function wordsOf(text: string): Word[] {
  return [...text.matchAll(WORD)].map((match) => ({ text: fold(match[0]), start: match.index!, end: match.index! + match[0].length }));
}

const sequenceAt = (words: readonly Word[], at: number, sequence: readonly string[]) =>
  sequence.every((part, offset) => words[at + offset]?.text === part);

/** The longest member name the words spell from `at`, with every member who has that name. */
function nameAt(words: readonly Word[], at: number, names: readonly Name[]): Name | null {
  return names.find((name) => sequenceAt(words, at, name.parts)) ?? null;
}

/** A name that ends at `end` (exclusive), longest first. */
function nameEndingAt(words: readonly Word[], end: number, names: readonly Name[]): Name | null {
  return names.find((name) => end - name.parts.length >= 0 && sequenceAt(words, end - name.parts.length, name.parts)) ?? null;
}

function skipLeading(words: readonly Word[]): number {
  let at = 0;
  while (at < words.length) {
    if (words[at].text === "all" && words[at + 1]?.text === "right") { at += 2; continue; }
    if (!FILLERS.has(words[at].text)) break;
    at += 1;
  }
  return at;
}

function skipTrailing(words: readonly Word[], floor: number): number {
  let end = words.length;
  while (end > floor && TRAILING_FILLERS.has(words[end - 1].text)) end -= 1;
  return end;
}

/** The bots a line opens with: "Maya, …", "Maya and Theo, …", "Maya Theo …". */
function leadingNames(words: readonly Word[], start: number, names: readonly Name[]): Name[] {
  const found: Name[] = [];
  let at = start;
  for (;;) {
    const name = nameAt(words, at, names);
    if (!name) break;
    found.push(name);
    at += name.parts.length;
    if (words[at]?.text === "and" && nameAt(words, at + 1, names)) { at += 1; continue; }
    if (nameAt(words, at, names)) continue;
    break;
  }
  return found;
}

/** The bots a line closes with: "…, Maya?", "… Maya and Theo?". */
function trailingNames(text: string, words: readonly Word[], floor: number, end: number, names: readonly Name[]): Name[] {
  const found: Name[] = [];
  let at = end;
  for (;;) {
    const name = nameEndingAt(words, at, names);
    if (!name || at - name.parts.length < floor) break;
    found.unshift(name);
    at -= name.parts.length;
    if (words[at - 1]?.text === "and" && at - 1 > floor && nameEndingAt(words, at - 1, names)) { at -= 1; continue; }
    if (nameEndingAt(words, at, names) && at - 1 >= floor) continue;
    break;
  }
  if (!found.length || at <= floor) return [];
  const before = text.slice(words[at - 1].end, words[at].start);
  const asked = /\?\s*$/.test(text) && !PREPOSITIONS.has(words[at - 1].text);
  return /[,;:—–-]/.test(before) || asked ? found : [];
}

const CHECK_REQUEST = /^(?:can|could|would) you (?:please )?(?:check|tell me|ask everyone)(?: if| whether)? /;
const CHECK_SUBJECT = /^(?:there (?:is|are)|(?:is|are) there|is|are|do (?:we|you|any of you) have|does (?:anyone|anybody|everyone) have|have we got) /;
const CHECK_SCOPE = / (?:for (?:me|us|anyone|the team)|from (?:me|us)|on (?:your|our) (?:side|end)|in (?:this|the) (?:room|team|meeting)|with (?:you|anyone)|that (?:i|we) (?:need|have) to (?:do|review|approve|address))$/;
const WORK_ITEM = /^(?:tasks?|work|items?|action items?|requests?|questions?|approvals?|issues?|things?)$/;

function pendingWorkCheck(words: readonly Word[], start: number, end: number): boolean {
  const question = words.slice(start, end).map(word => word.text).join(" ")
    .replace(CHECK_REQUEST, "").replace(/ (?:right now|today|please)$/, "").replace(CHECK_SCOPE, "");
  if (/^(?:does (?:anyone|anybody) need anything|(?:is anyone blocked|anyone is blocked)|who is blocked|who needs (?:my help|me))$/.test(question)) return true;
  if (/^(?:what's|what is|what all is|what do we have) (?:still )?(?:pending|outstanding|left to do|waiting on me)$/.test(question)) return true;

  const subject = question.replace(CHECK_SUBJECT, "");
  const work = subject.replace(/^(?:any other|any more|any|anything else|anything|something) /, "").replace(/^still /, "");
  if (/^blockers?$/.test(work)) return true;
  if (work === question) return false;
  if (/^(?:pending|outstanding|open|unfinished|waiting (?:on|for) me)$/.test(work)) return true;
  const item = work.replace(/^(?:pending|outstanding|open|unfinished) /, "").replace(/ (?:still )?(?:pending|left|open|outstanding)$/, "");
  return item !== work && WORK_ITEM.test(item);
}

function roundAsked(words: readonly Word[], start: number, end: number): boolean {
  for (let at = 0; at < words.length; at++) if (ROUND_ANYWHERE.some((phrase) => sequenceAt(words, at, phrase))) return true;
  if (ROUND_VOCATIVE.some((phrase) => sequenceAt(words, start, phrase))) return true;
  return ROUND_VOCATIVE.some((phrase) => end - phrase.length >= start && sequenceAt(words, end - phrase.length, phrase));
}

const IMPERATIVE = /^(?:tell me|give me|analyze|analyse|design|plan|explore|help|focus on|get|take|collect|research|find|check|write|draft|prepare|send|review|build|fix|make|create|update|look|gather|handle|work|summarize|investigate|test|run|compare|list|search|skip|sit out)\b/;
const DIRECT = /^(?:(?:i|we) (?:want|need|would like) you to|i'd like you to|(?:can|could|would|will) you|you (?:should|can|will|need to|have to)|please)\b/;
const REQUEST = /(?:^| )((?:(?:i|we) (?:want|need|would like)|i'd like|we'd like)(?: that)?(?: (?:a|an|uh|um|the))?)$/;
const REPORTED = new Set(["if", "whether", "that", "when", "why", "watch", "watched", "help", "let", "see", "saw", "have", "heard", "think", "ask", "asked", "tell", "told"]);
const STAND_DOWN = /^(?:(?:okay|please|just|you should|you can) )*(?:do nothing|sit this out|skip this one)\b/;

type Clause = { start: number; body: number; owners: Name[]; independent: boolean };
const phrase = (words: Word[], from: number, to: number) => words.slice(Math.max(0, from), to).map(w => w.text).join(" ");

function unknownOwner(words: Word[], at: number, names: Name[]): Clause | undefined {
  if (!["want", "need"].includes(words[at].text)) return;
  const pronoun = ["i", "we"].includes(words[at - 1]?.text);
  if (!pronoun && words[at - 1]?.text !== "ai") return;
  const target = words[at + 1]?.text;
  if (!target || nameAt(words, at + 1, names) || ["that", "to", "us", "me", "them", "him", "her"].includes(target)) return;
  if (target === "you" && (["and", "also", "then"].includes(words[at - 2]?.text) || nameEndingAt(words, at - 1, names))) return;
  const verb = words[at + 2]?.text;
  if (verb === "to" || verb === "should" || verb?.endsWith("ing")) {
    return { start: pronoun ? at - 1 : at, body: at + (verb.endsWith("ing") ? 2 : 3), owners: [], independent: false };
  }
}

function assignmentClauses(text: string, words: Word[], start: number, names: Name[]): Clause[] {
  const candidates: Clause[] = [];
  for (let at = start; at < words.length; at++) {
    const owners = leadingNames(words, at, names);
    if (!owners.length) {
      const unknown = unknownOwner(words, at, names);
      if (unknown) candidates.push(unknown);
      continue;
    }
    const prev = words[at - 1]?.text;
    const punctuated = /[,;:.!?]/.test(text.slice(words[at - 1]?.end ?? 0, words[at].start));
    const boundary = at === start || punctuated || ["and", "then", "also", "next"].includes(prev);
    const before = phrase(words, at - 6, at);
    const request = before.match(REQUEST)?.[1] ??
      (/(?:^| )(?:ai|and|then) (?:want|need)$/.test(before) || at === start + 1 && ["want", "need"].includes(prev) ? prev : undefined);
    if (!boundary && !request && (PREPOSITIONS.has(prev) || REPORTED.has(prev))) continue;

    const ownerStart = at;
    let next = at;
    for (const owner of owners) {
      if (next !== at && words[next]?.text === "and") next++;
      next += owner.parts.length;
    }
    at = next - 1;
    const after = phrase(words, next, next + 12);
    const direct = after.match(DIRECT)?.[0];
    const modal = after.match(/^(?:to|should|will)\b/)?.[0];
    const imperative = IMPERATIVE.test(after) || /^do\b/.test(after);
    if (!direct && !modal && !imperative) continue;
    const independent = !!direct || !!request || (boundary && modal !== "to");
    const intro = direct ?? modal;
    const body = next + (intro ? intro.split(" ").length : 0);
    candidates.push({ start: ownerStart - (request ? request.split(" ").length : 0), body, owners, independent });
    at = body - 1;
  }
  return candidates.filter(c => c.independent || candidates.length > 1);
}

function assignments(text: string, words: Word[], start: number, names: Name[]) {
  const clauses = assignmentClauses(text, words, start, names);
  const addressed = leadingNames(words, start, names);
  const idle = new Set<string>();
  const parts = new Map<string, string[]>(), missing: string[] = [];
  for (const [i, clause] of clauses.entries()) {
    addressed.push(...clause.owners);
    const end = clauses[i + 1]?.start ?? words.length;
    if (clause.body >= end) continue;
    const body = text.slice(words[clause.body].start, words[end]?.start).trim()
      .replace(/(?:\s+(?:and|then|also))?[,; ]*$/i, "");
    const inactive = STAND_DOWN.test(phrase(words, clause.body, Math.min(end, clause.body + 10)));
    if (!clause.owners.length) missing.push(body);
    for (const owner of clause.owners) {
      const id = owner.members[0].id;
      if (inactive) idle.add(id);
      else idle.delete(id);
      if (clauses.length > 1) {
        const tasks = parts.get(id) ?? [];
        tasks.push(body);
        parts.set(id, tasks);
      }
    }
  }
  return { addressed, idle, parts, missing };
}

/** `attendees`: how many of the members are in the meeting, for "all three of you". */
export function meetingAddress(text: string, members: readonly Member[], attendees = members.length): MeetingAddress {
  text = text.replace(/([a-z0-9])I(?=\s+(?:want|need|would like)\b)/g, "$1 I");
  const words = wordsOf(text);
  if (!words.length) return { kind: "open" };
  const byName = new Map<string, Name>();
  for (const member of members) {
    const parts = wordsOf(member.name).map((word) => word.text);
    if (!parts.length) continue;
    const key = parts.join(" ");
    const entry = byName.get(key) ?? { parts, members: [] };
    entry.members.push(member);
    byName.set(key, entry);
  }
  const names = [...byName.values()].sort((a, b) => b.parts.length - a.parts.length);
  const start = skipLeading(words);
  const end = skipTrailing(words, start);
  const { addressed, idle, parts, missing } = assignments(text, words, start, names);
  if (!addressed.length) addressed.push(...trailingNames(text, words, start, end, names));
  const shared = addressed.find((name) => name.members.length > 1);
  if (shared) return { kind: "ambiguous", name: shared.members[0].name };
  if (addressed.length || missing.length) return {
    kind: "named", botIds: [...new Set(addressed.map(name => name.members[0].id))],
    ...(idle.size ? { idleIds: [...idle] } : {}),
    ...(parts.size ? { parts } : {}),
    ...(missing.length ? { missing } : {}),
  };
  const line = words.map(w => w.text).join(" ");
  if (/^(?:(?:ok|okay|so) )*(?:hi|hello|hey|good (?:morning|afternoon|evening))(?: (?:there|everyone|everybody|guys|folks|team|all|you all))?$/.test(line)) return { kind: "greeting" };
  const count = line.match(/^(?:(?:ok|okay|so|please) )*(?:(?:i|we) (?:want|need|would like) )?all (\d+|two|three|four|five|six|seven|eight|nine|ten) (?:of you|bots)\b/)?.[1];
  if (count && [attendees, members.length].includes(Number(count) || ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].indexOf(count) + 2)) return { kind: "round" };
  if (!roundAsked(words, start, end)) {
    const presence = words[0]?.text === "is" && ["there", "dear", "here", "on"].includes(words[2]?.text);
    const heard = words[presence ? 1 : start]?.text;
    if (heard && (presence || (heard.length >= 4 && text.slice(words[start].end).startsWith(",")))) {
      const matches = names.filter(n => n.parts.length === 1 && (n.parts[0] === heard ||
        (heard.length >= 4 && n.parts[0].length === heard.length + 1 && n.parts[0].startsWith(heard))));
      const exact = matches.find(n => n.parts[0] === heard);
      if (exact && exact.members.length > 1) return { kind: "ambiguous", name: exact.members[0].name };
      const match = exact ?? (matches.length === 1 ? matches[0] : undefined);
      if (match?.members.length === 1) return { kind: "named", botIds: [match.members[0].id] };
    }
    return pendingWorkCheck(words, start, end) ? { kind: "round" } : { kind: "open" };
  }
  const vocative = new Set(ROUND_VOCATIVE.flat());
  const courtesyOnly = words.every((word) => COURTESY.has(word.text) || vocative.has(word.text) || FILLERS.has(word.text));
  if (courtesyOnly) return { kind: "nobody" };
  if (["guys", "team", "folks"].includes(words[start]?.text) &&
      !words.some((_, i) => ROUND_ANYWHERE.some(phrase => sequenceAt(words, i, phrase)))) return { kind: "round", teamIntro: true };
  return { kind: "round" };
}
