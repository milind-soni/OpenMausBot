import { fromMarkdown } from "mdast-util-from-markdown";

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

// Everything here runs on the server's only thread, over whole replies and whole tool commands, so its work must grow with
// the text and not with its square. A pattern that reads far ahead and then fails would do that again from every later start.
// The patterns below take what they read either way: their closing part is optional, and a match without it is put back
// as it was. That skips only starts that would fail for the same missing part.

function stripEmphasis(text: string): string {
  // Only * and _ mark emphasis, and the parser is slow on some long text that has neither (a run of `>`).
  if (!/[*_]/.test(text)) return text;
  const pending: MarkdownNode[] = [fromMarkdown(text)];
  const markers: Array<[number, number]> = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.children) pending.push(...node.children);
    if (node.type !== "emphasis" && node.type !== "strong") continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const width = node.type === "strong" ? 2 : 1;
    markers.push([start, start + width], [end - width, end]);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of markers.sort((a, b) => a[0] - b[0])) {
    parts.push(text.slice(cursor, start));
    cursor = end;
  }
  return parts.join("") + text.slice(cursor);
}

function describeCodeBlock(fence: string): string {
  const lang = fence.trim().split(/\s+/)[0]?.replace(/[^a-z0-9+#]/gi, "") ?? "";
  type SpokenLanguages = Record<string, string>;
  const spoken: SpokenLanguages = {
    ts: "TypeScript",
    tsx: "TypeScript",
    js: "JavaScript",
    jsx: "JavaScript",
    py: "Python",
    sh: "shell",
    bash: "shell",
    zsh: "shell",
    json: "JSON",
    yml: "YAML",
    yaml: "YAML",
    sql: "SQL",
    rs: "Rust",
    go: "Go",
    swift: "Swift",
    diff: "diff",
  };
  const name = spoken[lang.toLowerCase()];
  return name ? `. (a ${name} code block) ` : ". (a code block) ";
}

const PATH_RUN = /[\w.@/-]+/g;
const FILE_NAME = /^[\w.-]+\.\w{1,6}\b/;

/** One run of path characters. Names joined by single slashes are one path, cut to its last file name (`a/b.ts/c` keeps `/c`). */
function shortenRun(run: string): string {
  const names = run.split("/");
  const kept: string[] = [];
  for (let i = names.length - 1; i >= 0; i--) {
    kept.push(names[i]!);
    if (i > 0 && names[i - 1] && FILE_NAME.test(names[i]!)) while (i > 0 && names[i - 1]) i--;
  }
  return kept.reverse().join("/");
}

/** The file, not the path to it. Returns at most `limit` characters and reads no further than they need. */
function shortenPaths(text: string, limit = Infinity): string {
  let out = "";
  let at = 0;
  PATH_RUN.lastIndex = 0;
  for (let run; out.length < limit && (run = PATH_RUN.exec(text)); at = PATH_RUN.lastIndex) {
    out += text.slice(at, run.index) + shortenRun(run[0]);
  }
  if (out.length < limit) out += text.slice(at);
  return out.slice(0, limit);
}

function skipLinkSpace(text: string, start: number): number {
  const space = /[ \t]*(?:(?:\r\n?|\n)[ \t]*)?/y;
  space.lastIndex = start;
  space.test(text);
  return space.lastIndex;
}

function literalEnd(text: string, start: number): number | undefined {
  const open = text.charAt(start);
  const close = open === "<" ? ">" : open === "(" ? ")" : open;
  for (let at = start + 1; at < text.length; at++) {
    const char = text.charAt(at);
    if (char === close) return at + 1;
    if (char === open) return;
    if (char === "\\" && !/[\r\n]/.test(text.charAt(at + 1))) at++;
    if (char === "\n" || char === "\r") {
      if (open === "<") return;
      const next = skipLinkSpace(text, at);
      if (/[\r\n]/.test(text.charAt(next))) return;
      at = next - 1;
    }
  }
}

function addressEnd(text: string, start: number, nestedEnds: Map<number, number | undefined>): number | undefined {
  if (text[start] === "<") return literalEnd(text, start);
  if (nestedEnds.has(start)) return nestedEnds.get(start);
  const openings: number[] = [];
  for (let at = start; at < text.length; at++) {
    const char = text.charAt(at);
    if (/[ \t\r\n]/.test(char)) {
      if (at === start) return;
      if (!openings.length) return at;
      nestedEnds.set(openings.at(-1)!, at);
      return;
    }
    if (char === "\\" && /[\\()]/.test(text.charAt(at + 1))) {
      at++;
    } else if (char === "(") {
      openings.push(at + 1);
      nestedEnds.set(at + 1, undefined);
    } else if (char === ")") {
      if (!openings.length) return at;
      nestedEnds.set(openings.pop()!, at);
    }
  }
}

function linkEnd(text: string, start: number, nestedEnds: Map<number, number | undefined>): number | undefined {
  const address = addressEnd(text, skipLinkSpace(text, start), nestedEnds);
  if (address === undefined) return;
  let at = skipLinkSpace(text, address);
  if (at > address && /["'(]/.test(text.charAt(at))) {
    const title = literalEnd(text, at);
    if (title === undefined) return;
    at = skipLinkSpace(text, title);
  }
  if (text[at] === ")") return at + 1;
}

function speakLinks(text: string, kind: "image" | "link"): string {
  const labels = kind === "image" ? /!\[([^\]]*)(\]\()?/g : /\[([^\]]+)(\]\()?/g;
  const nestedEnds = new Map<number, number | undefined>();
  let result = "";
  let cursor = 0;
  for (let match; (match = labels.exec(text));) {
    if (!match[2]) continue;
    const end = linkEnd(text, labels.lastIndex, nestedEnds);
    if (end === undefined) continue;
    result += text.slice(cursor, match.index);
    const label = match[1]!;
    if (kind === "image") {
      const description = stripEmphasis(label);
      result += description ? `. (image: ${description}) ` : ". (an image) ";
    } else {
      result += label;
    }
    cursor = end;
    labels.lastIndex = end;
  }
  return result + text.slice(cursor);
}

const ENDS_SENTENCE = /[.!?:;]\s*$/;

export function speakable(input: string): string {
  if (!input) return "";
  let text = input;

  // Fenced code first: nothing inside it may meet the rules below.
  text = text.replace(/```([^\n]*)(?:(\n)[\s\S]*?(?:```|$))?/g, (whole, fence: string, body?: string) => (body ? describeCodeBlock(fence) : whole));
  text = text.replace(/~~~([^\n]*)(?:(\n)[\s\S]*?(?:~~~|$))?/g, (whole, fence: string, body?: string) => (body ? describeCodeBlock(fence) : whole));
  text = stripEmphasis(text);

  // Images before links: the syntax differs by one character.
  text = speakLinks(text, "image");
  text = speakLinks(text, "link");
  text = text.replace(/<https?:\/\/[^>\s]+(>?)/g, (whole, closed: string) => (closed ? " a link " : whole));
  text = text.replace(/\bhttps?:\/\/\S+/g, " a link ");

  text = text.replace(/^[\s:-]*(\|[\s|:-]*$)?/gm, (whole, rule?: string) => (rule ? "" : whole));
  text = text.replace(/^\s*(?:\|(.+)\|\s*$)?/gm, (whole, row?: string) =>
    row
      ? row
          .split("|")
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(", ")
      : whole,
  );

  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => (code.length <= 40 ? code : " that snippet "));

  text = text.replace(/^\s{0,3}#{1,6}\s+(.*)$/gm, (_m, head: string) =>
    ENDS_SENTENCE.test(head) ? head : `${head.trim()}.`,
  );

  const dropMarker = (whole: string, marker?: string) => (marker ? "" : whole);
  text = text.replace(/^\s*([-*+]\s+)?/gm, dropMarker);
  text = text.replace(/^\s*(\d+[.)]\s+)?/gm, dropMarker);
  text = text.replace(/^\s*(>\s?)?/gm, dropMarker);
  text = text.replace(/^\s*((?:[-*_]\s*){3,}$)?/gm, dropMarker);

  text = text.replace(/~~(.*?)~~/g, "$1");

  text = text.replace(/\[[ xX]\]\s*/g, "");

  text = shortenPaths(text);

  // A voice either ignores emoji or announces them by name.
  text = text.replace(
    // oxlint-disable-next-line no-misleading-character-class -- variation selectors are stripped on their own, not as part of a grapheme
    /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu,
    "",
  );

  text = text.replace(/\n{2,}/g, ". ");
  text = text.replace(/\n/g, ". ");

  text = text.replace(/\s+/g, " ");
  text = text.replace(/\s+([.,!?;:])/g, "$1");
  text = text.replace(/(?:\.\s*){2,}/g, ". ");
  text = text.replace(/,\s*\./g, ".");
  text = text.trim();

  // A synthesizer renders a lone full stop as a click: nothing to say means nothing to send.
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

// The first spoken block bounds time-to-first-audio, so the voice path caps it
// tighter than the general maxChars.
export const VOICE_FIRST_BLOCK_MAX_CHARS = 90;

const BOUNDARY = /(?<!\b(?:e\.g|i\.e|etc|vs|Dr|Mr|Mrs|Ms|No|approx))(?<![.\d])([.!?])(["')\]]*)\s+/g;
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const sentences = (text: string): string[] => {
  // A sentinel, not " ": the boundary match consumes the trailing space.
  const MARK = "\u0000";
  return text.replace(BOUNDARY, `$1$2${MARK}`).split(MARK).map((s) => s.trim()).filter(Boolean);
};

// Devanagari, Arabic, Armenian and CJK sentences end without the space BOUNDARY asks for. A line break followed by a
// lower-case letter is a wrapped line.
const SENTENCE_END = new RegExp(`${BOUNDARY.source}|[。！？｡।॥۔؟։]["')\\]”’」』）】]*|\\n(?![\\t ]*\\p{Ll})`, "gu");

/** Where to end the first request: the last sentence end that fits, else a line break, a clause, a word, a character. */
function requestCut(text: string, maxChars: number): number {
  let cut = 0;
  // One character past the limit, so a full stop on the limit is seen with the space after it.
  for (const match of text.slice(0, maxChars + 1).matchAll(SENTENCE_END)) {
    const end = match.index + match[0].trimEnd().length;
    if (end <= maxChars) cut = end;
  }
  if (cut <= 0) cut = text.lastIndexOf("\n", maxChars);
  if (cut > 0) return cut;
  const piece = splitLong(text.slice(0, maxChars + SEGMENT_AHEAD), maxChars)[0]!;
  if (piece.length <= maxChars) return piece.length;
  for (const { index } of GRAPHEME_SEGMENTER.segment(text.slice(0, maxChars + 1))) if (index <= maxChars) cut = index;
  if (cut > 0) return cut;
  return /[\uD800-\uDBFF]/.test(text[maxChars - 1]!) ? maxChars - 1 : maxChars;
}

/** The text in order, in pieces of at most `maxChars`, for a provider that limits one request. */
export function splitForRequests(text: string, maxChars: number): string[] {
  const out: string[] = [];
  let rest = text.length > maxChars ? text.trim() : text;
  while (rest.length > maxChars) {
    const cut = requestCut(rest, maxChars);
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function toUtterances(
  input: string,
  { minChars = 12, maxChars = 320, firstBlockMaxChars }: {
    minChars?: number;
    maxChars?: number;
    firstBlockMaxChars?: number;
  } = {},
): string[] {
  const text = speakable(input);
  if (!text) return [];

  const rough = sentences(text);

  const out: string[] = [];
  for (const piece of rough) {
    const parts = piece.length <= maxChars ? [piece] : splitLong(piece, maxChars);
    for (const part of parts) {
      const prev = out[out.length - 1];
      if (prev && prev.length + part.length + 1 <= maxChars && (prev.length < minChars || part.length < minChars)) {
        out[out.length - 1] = `${prev} ${part}`;
      } else {
        out.push(part);
      }
    }
  }
  // The cap goes on the assembled first block: the minChars merge above can
  // glue a later piece onto it, so capping the first rough piece is not enough.
  const first = out[0];
  if (firstBlockMaxChars !== undefined && first !== undefined && first.length > firstBlockMaxChars) {
    out.splice(0, 1, ...splitLong(first, firstBlockMaxChars));
  }
  return out;
}

function splitLong(text: string, maxChars: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const at = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" — "));
    let cut = at > maxChars / 2 ? at + 1 : window.lastIndexOf(" ");
    if (cut <= 0) {
      cut = unspacedCut(rest, maxChars);
    }
    if (cut <= 0) break;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// Past the cap, how much text the word segmenter reads to place its boundaries: reading the whole rest for every block
// made a long reply without spaces take time with the square of its length.
const SEGMENT_AHEAD = 1000;

function unspacedCut(text: string, maxChars: number): number {
  let firstWord: Intl.SegmentData | undefined;
  let cut = -1;
  for (const segment of WORD_SEGMENTER.segment(text.slice(0, maxChars + SEGMENT_AHEAD))) {
    if (segment.index > maxChars) break;
    if (!segment.isWordLike) continue;
    if (firstWord) cut = segment.index;
    else firstWord = segment;
  }
  if (cut > 0 || !firstWord || !/^[\p{Script_Extensions=Katakana}\p{M}]+$/u.test(firstWord.segment)) return cut;
  for (const { index } of GRAPHEME_SEGMENTER.segment(firstWord.segment)) {
    const boundary = firstWord.index + index;
    if (boundary > maxChars) break;
    if (index > 0) cut = boundary;
  }
  return cut;
}

export function narrateTool(toolName: string): string | null {
  const name = toolName.replace(/^mcp__[^_]+__/, "").trim();
  if (!name) return null;
  if (/^(auto-approved|error):/i.test(name)) return null;

  const bare = name.toLowerCase();
  const verbs: Array<[RegExp, string]> = [
    [/^(bash|shell|terminal|run_command|execute|computer_exec)$/, "running a command"],
    [/^(read|read_file|view)$/, "reading a file"],
    [/^(write|create_file)$/, "writing a file"],
    [/^(edit|apply_patch|str_replace|multiedit)$/, "editing a file"],
    [/^(grep|search|glob|find)$/, "searching"],
    [/^(web_?search|websearch)$/, "searching the web"],
    [/^(web_?fetch|fetch)$/, "reading a page"],
    [/^screenshot$/, "looking at the screen"],
    [/^(click|type_text|press_key|scroll|computer_batch)$/, "using the computer"],
    [/^open_url$/, "opening a page"],
    [/^list_bots$/, "checking who's around"],
    [/^trigger$/, "working on an automation"],
    [/^trigger_info$/, "checking automations"],
    [/^delete_trigger$/, "deleting an automation"],
    [/^ask_bot$/, "asking a teammate"],
  ];
  for (const [pattern, phrase] of verbs) {
    if (pattern.test(bare)) return phrase;
  }
  const short = shortenPaths(name, 40);
  return /^[\w .:/-]+$/.test(short) ? `running ${short}` : null;
}
