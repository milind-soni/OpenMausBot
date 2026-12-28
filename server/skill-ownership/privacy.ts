// A lesson leaves a bot's private context only as an abstract rule. A known open risk: a name written in lower case
// that never appeared capitalized in the conversation, and is no greeting's object, is not caught here.

export const CLAIM_MAX = 240;
export const NAME_PLACEHOLDER = "<name>";

const URL = /\b(?:https?:\/\/|www\.)\S+/gi;
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
const HANDLE = /(^|\s)@[\w.-]+/g;
const NUMBER = /\+?\d[\d\s().-]{5,}\d/g;
const QUOTE = /["“”]([^"“”]{1,200})["“”]/g;
const GREETING = /\b(hey|hi|hello|dear|thanks|thank you)\s+(\p{L}[\p{L}\p{M}]*)/giu;
/** One word: letters only. "Zorvane-Labs" is two words and "Lumo's" is "Lumo" and "s", wherever names are found or replaced. */
const WORD = /\p{L}[\p{L}\p{M}]*/gu;
const POSSESSIVE = /^['’]s\b/u;

const STARTERS = new Set([
  "never", "always", "use", "do", "don", "dont", "keep", "write", "open", "start", "the", "a", "an", "when", "if", "put",
  "avoid", "lead", "end", "every", "each", "no", "only", "before", "after", "in", "for", "make", "show", "list", "add",
  "remove", "prefer", "say", "ask", "check", "copy", "drop", "replace", "state", "give", "name", "send", "read", "follow",
  "greet", "address", "sign", "skip", "match", "quote", "price", "proposals", "proposal", "emails", "email", "replies",
  "reply", "headlines", "headline", "section", "sections", "numbers", "spacing", "this", "that", "these", "it", "be",
  "run", "test", "fix", "cut", "phrase", "call", "set", "mark", "link", "include", "explain", "describe", "turn", "on",
  "our", "we", "you", "your", "my", "to", "at", "by", "with", "from", "and", "or", "but", "so", "then", "here", "there",
  "include", "mention", "limit", "stop", "let", "try", "aim", "favor", "favour", "respond", "answer", "offer", "report",
  "summarize", "summarise", "confirm", "note", "bullet", "bold", "format", "sort", "group", "split", "merge", "combine",
  "tag", "label", "close", "finish", "wait", "post", "share", "attach", "cite", "thank", "apologize", "apologise", "lint",
  "clients", "customers", "users", "people", "most", "many", "some", "all", "any", "both", "short", "long", "plain",
  "clear", "formal", "casual", "friendly", "polite", "headings", "titles", "subject", "subjects", "tables", "bullets",
  "lists", "dates", "times", "prices", "costs", "pull", "code", "tests", "branch", "branches", "commit", "commits",
  "deploys", "releases", "release", "tickets", "ticket", "drafts", "draft", "one", "two", "three", "first", "second",
  "last", "next", "new", "old", "less", "more", "fewer", "even", "also", "just", "still", "once", "what", "why", "how",
  "who", "where", "which", "while", "until", "since", "because", "unless", "though", "although", "not", "yes", "is",
  "are", "was", "were", "has", "have", "had", "can", "could", "should", "would", "will", "may", "might", "must", "keep",
  "changes", "change", "steps", "step", "tone", "copy", "openers", "opener", "greetings", "greeting", "messages",
  "message", "posts", "comments", "comment", "notes", "summaries", "summary", "links", "images", "charts", "tags",
  "accept", "act", "adapt", "adjust", "agree", "align", "allow", "apply", "archive", "arrange", "assign", "assume",
  "attach", "audit", "automate", "avoid", "back", "batch", "bound", "break", "bring", "build", "bump", "calculate",
  "cancel", "capture", "centre", "center", "change", "chase", "choose", "clean", "clarify", "collect", "come", "commit",
  "compare", "compress", "configure", "connect", "consider", "contact", "continue", "convert", "correct", "count", "cover", "create",
  "credit", "cross", "decide", "declare", "default", "define", "delete", "deliver", "deploy", "design", "designs", "detect",
  "develop", "diff", "disable", "discuss", "display", "document", "double", "draw", "edit", "email", "emphasize", "enable",
  "encode", "end", "enforce", "ensure", "escalate", "estimate", "evaluate", "expand", "expect", "export", "extract", "fail",
  "fetch", "file", "fill", "filter", "flag", "flip", "focus", "fold", "forward", "freeze", "gather", "generate",
  "get", "go", "grant", "guard", "handle", "hide", "highlight", "hold", "host", "identify", "ignore", "import",
  "improve", "indent", "inform", "insert", "inspect", "install", "invite", "isolate", "join", "jump", "lay", "leave",
  "lift", "load", "localize", "lock", "log", "look", "lower", "maintain", "measure", "migrate", "minimize", "mirror",
  "monitor", "move", "need", "number", "omit", "order", "outline", "own", "pack", "page", "pair", "parse",
  "pass", "patch", "pause", "pick", "pin", "place", "plan", "point", "polish", "prepare", "present", "preserve",
  "print", "prioritize", "probe", "produce", "profile", "promote", "protect", "prove", "provide", "publish", "push", "quarantine",
  "query", "queue", "quote", "raise", "rank", "rate", "re", "reach", "rebase", "record", "recover", "reduce",
  "refactor", "refer", "refresh", "reject", "release", "reload", "remind", "rename", "render", "repeat", "rephrase", "reproduce",
  "request", "require", "reset", "resize", "resolve", "rest", "restart", "restore", "retry", "return", "reuse", "revert",
  "review", "rewrite", "roll", "rotate", "round", "route", "save", "scan", "schedule", "scope", "score", "search",
  "secure", "select", "separate", "serve", "settle", "ship", "shorten", "sign", "simplify", "size", "slow", "spell",
  "squash", "stage", "standardize", "stay", "store", "stream", "structure", "style", "submit", "suggest", "supply", "support",
  "swap", "switch", "sync", "take", "target", "teach", "tell", "think", "throttle", "tidy", "time", "trace",
  "track", "translate", "trim", "trust", "undo", "unify", "unpin", "update", "upgrade", "upload", "validate", "verify",
  "version", "view", "walk", "warn", "watch", "wrap", "write",
]);
const KEEP = new Set(["i", "ok", "okay", "ai", "pdf", "url", "faq", "cta", "seo", "api", "ui", "ux", "kpi", "roi", "s"]);

type Token = { word: string; lower: string; at: number; capitalized: boolean; sentenceStart: boolean; possessive: boolean };

function tokens(text: string): Token[] {
  const out: Token[] = [];
  for (const match of text.matchAll(WORD)) {
    const at = match.index;
    const word = match[0];
    const before = text.slice(0, at);
    out.push({
      word, lower: word.toLowerCase(), at,
      capitalized: /^\p{Lu}\p{Ll}/u.test(word),
      sentenceStart: !before.trim() || /[.!?;:\n]\s*$/.test(before) || /^\W+$/u.test(before),
      possessive: POSSESSIVE.test(text.slice(at + word.length)),
    });
  }
  return out;
}

const knownWords = (text: string) => new Set(tokens(text).map((token) => token.lower));

/** A capitalized word that is no ordinary sentence opener and no word the skill itself uses: it may be a name. */
function doubtful(token: Token, known: ReadonlySet<string>): boolean {
  return token.capitalized && !known.has(token.lower) && !KEEP.has(token.lower) && !STARTERS.has(token.lower);
}

/** Whether a capitalized word is most likely a name: a doubtful one mid-sentence, or possessive at a sentence start. */
function nameLike(token: Token, known: ReadonlySet<string>): boolean {
  return doubtful(token, known) && (!token.sentenceStart || token.possessive);
}

/** The words in `text` that look like names and do not appear in `known`. */
export function likelyNames(text: string, known = ""): string[] {
  const knownSet = knownWords(known);
  return [...new Set(tokens(text).filter((token) => nameLike(token, knownSet)).map((token) => token.lower))];
}

/** A line that may name a person or client: any doubtful capitalized word, a sentence's first included. It stays private. */
export function holdsPrivateName(line: string, skillText: string): boolean {
  const known = knownWords(skillText);
  return tokens(line).some((token) => doubtful(token, known));
}

export type AbstractedLesson = { claim: string } | { refused: string };

/** The lesson as it may go upstream: one line, no links, addresses, handles, numbers, quotes of free text or names. */
export function abstractLesson(raw: string, context: { skillText: string; privateTerms?: readonly string[] }): AbstractedLesson {
  const known = knownWords(context.skillText);
  const terms = new Set((context.privateTerms ?? []).map((term) => term.toLowerCase()).filter((term) => term.length > 1 && !known.has(term)));
  let text = raw.replace(/\s+/g, " ").trim();
  text = text.replace(URL, "").replace(EMAIL, "").replace(HANDLE, "$1").replace(NUMBER, "");
  text = text.replace(GREETING, (_whole, greeting: string, name: string) =>
    known.has(name.toLowerCase()) || name === "name" ? `${greeting} ${name}` : `${greeting} ${NAME_PLACEHOLDER}`);
  text = text.replace(QUOTE, (whole, inner: string) => {
    const words = tokens(inner);
    const general = words.length <= 4 && words.every((token) => !terms.has(token.lower) && (!token.capitalized || /^(hey|hi|hello|dear)$/i.test(token.word)));
    return general ? whole : "";
  });
  text = replaceTokens(text, (token) => terms.has(token.lower) || nameLike(token, known));
  text = text.replace(/<<name>>/g, NAME_PLACEHOLDER).replace(/\s+([,.;:!?])/g, "$1").replace(/\s{2,}/g, " ").trim();
  if (text.length > CLAIM_MAX) text = `${text.slice(0, CLAIM_MAX - 1).trimEnd()}…`;
  if (tokens(text).filter((token) => token.lower !== "name" && token.lower !== "s").length < 3) return { refused: "too little is left once private details are taken out" };
  if (tokens(text).some((token) => doubtful(token, known))) return { refused: "a capitalized word in it may name someone" };
  return { claim: text };
}

function replaceTokens(text: string, isName: (token: Token) => boolean): string {
  let out = "";
  let last = 0;
  for (const token of tokens(text)) {
    if (!isName(token)) continue;
    out += text.slice(last, token.at) + NAME_PLACEHOLDER;
    last = token.at + token.word.length;
  }
  return out + text.slice(last);
}

/** `text` with each of `terms` replaced by the name placeholder: for lines that leave the bot, such as a log. */
export function scrubNames(text: string, terms: readonly string[]): string {
  const wanted = new Set(terms.map((term) => term.toLowerCase()));
  return replaceTokens(text.replace(EMAIL, "").replace(URL, ""), (token) => wanted.has(token.lower));
}

/** True when none of `terms` appears in `text`, as a whole word and in any case. */
export function freeOf(text: string, terms: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return terms.every((term) => !new RegExp(`(?<![\\p{L}])${term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "u").test(lower));
}
