// Guards against internal runtime harness notifications leaking into user-facing
// assistant responses. When background tasks or subagents finish, ACP runtimes
// (like Google Antigravity or Anthropic harness) inject notifications into the model
// context using <SYSTEM_MESSAGE> wrappers. Confused or echoing models can sometimes
// regurgitate these blocks into the assistant message stream.

const PREAMBLE_REGEX = /^(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n?/gim;
/** Opens a leaked block: a preamble sentence with its opener, or an opener alone. */
const BLOCK_START_REGEX = /(?:(?:The following is a|Notice: This is a)\s*)?<SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;
const ORPHANED_TAG_REGEX = /<\/?SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;

const BLOCK_END_REGEX = /<\/SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;

/** Removes each leaked block, opened at its start in turn. An unclosed opener takes the rest of the text. Every opener
 * is met once: the text is not re-scanned from each of them. */
function stripSystemTagBlocks(text: string): string {
  let out = "", at = 0;
  for (;;) {
    BLOCK_START_REGEX.lastIndex = at;
    const start = BLOCK_START_REGEX.exec(text);
    if (!start) return out + text.slice(at);
    const end = start.index + start[0].length;
    BLOCK_END_REGEX.lastIndex = end;
    if (!BLOCK_END_REGEX.test(text)) return out + text.slice(at, start.index);
    out += text.slice(at, start.index);
    at = BLOCK_END_REGEX.lastIndex;
  }
}
/** A turn digest as the harness writes it (server/digest.ts), or as a model reworded it. "What I did this run: …" is the
 * bot's own prose. */
const DIGEST_LINE = /^\[What (?:.+? did in an earlier turn|this run did|(?!(?:I|[Ww]e) did )[^:\n]+? did (?:in this turn|this run|in this run|in earlier turns)): /;
function stripDigests(text: string): string {
  if (!text.includes("[What ")) return text;
  let fence = "";
  return text.split(/(?<=\n)/).filter(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
      return true;
    }
    if (mark) fence = mark;
    if (!line.startsWith("[What ") || !line.trimEnd().endsWith("]")) return true;
    return !DIGEST_LINE.test(line);
  }).join("");
}

const REPORT_NOTE = " (bot) · report · ";
const ENVELOPE_START = /\{\s*"bot"\s*:/;

function pushAll(out: string[], lines: string[]): void {
  for (const line of lines) out.push(line);
}

function isReportNote(line: string): boolean {
  const trimmed = line.trimEnd();
  return trimmed.startsWith("[From @") && trimmed.endsWith("]") && trimmed.includes(REPORT_NOTE);
}

function isReportEnvelope(line: string, afterNote = false): boolean {
  const trimmed = line.trim();
  if (trimmed[0] !== "{" || trimmed[trimmed.length - 1] !== "}") return false;
  try {
    const value = JSON.parse(trimmed) as Record<string, unknown>;
    if (afterNote) return Object.hasOwn(value, "bot") && Object.hasOwn(value, "task")
      && Object.hasOwn(value, "status") && Object.hasOwn(value, "result");
    return Object.keys(value).length === 4 && typeof value.bot === "string" && typeof value.task === "string"
      && typeof value.result === "string" && typeof value.status === "string"
      && ["completed", "failed", "cancelled"].includes(value.status);
  } catch {
    return false;
  }
}

function isJsonStringLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed[0] !== '"' || trimmed[trimmed.length - 1] !== '"') return false;
  try {
    return typeof JSON.parse(trimmed) === "string";
  } catch {
    return false;
  }
}

function stripTeammateReports(text: string): string {
  if (!text.includes(REPORT_NOTE) && !ENVELOPE_START.test(text)) return text;
  let fence = "";
  // A report note waiting for its body: it goes only together with a body this filter can remove,
  // so a reformatted report never loses its "information only" qualifier.
  let held: string[] | null = null;
  const out: string[] = [];
  const release = () => {
    if (held) pushAll(out, held);
    held = null;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
      out.push(line);
      continue;
    }
    if (mark) {
      release();
      fence = mark;
      out.push(line);
      continue;
    }
    if (isReportNote(line)) {
      release();
      held = [line];
      continue;
    }
    if (held && line.trim() === "") {
      held.push(line);
      continue;
    }
    if (held && (isReportEnvelope(line, true) || isJsonStringLine(line))) {
      pushAll(out, held.slice(1));
      held = null;
      continue;
    }
    release();
    if (!isReportEnvelope(line)) out.push(line);
  }
  // A note with nothing after it qualifies no body.
  if (held) pushAll(out, held.slice(1));
  return out.join("");
}

/** Drops leading and trailing blank lines in linear time while keeping indentation and trailing spaces on content lines. */
export function trimBlankLines(text: string): string {
  let start = 0;
  let lineStart = 0;
  let found = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9) continue;
    if (code === 13 || code === 10) {
      if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
      lineStart = i + 1;
      continue;
    }
    start = lineStart;
    found = true;
    break;
  }
  if (!found) return "";

  let end = text.length;
  let lineEnd = text.length;
  for (let i = text.length - 1; i >= start; i--) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9) continue;
    if (code === 13 || code === 10) {
      if (code === 10 && i > start && text.charCodeAt(i - 1) === 13) i--;
      lineEnd = i;
      continue;
    }
    end = lineEnd;
    break;
  }
  return text.slice(start, end);
}

/** Strips leaked harness system messages and prompt injection preambles from text. */
export function stripLeakedSystemHarnessMessages(
  text: string | null | undefined,
  options?: { preserveIndentation?: boolean },
): string {
  if (!text || typeof text !== "string") return "";
  let result = stripSystemTagBlocks(text);
  result = result.replace(PREAMBLE_REGEX, "");
  result = result.replace(ORPHANED_TAG_REGEX, "");
  result = stripDigests(result);
  result = stripTeammateReports(result);
  return options?.preserveIndentation ? trimBlankLines(result) : result.trim();
}

/** Returns true if the message text consists entirely of leaked system harness messages. */
export function isPureLeakedSystemHarnessMessage(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  const hasMarkers = /<SYSTEM_(?:MESSAGE|NOTIFICATION)>/i.test(text) || /The following is a <SYSTEM_/i.test(text) || text.includes("[What ") || text.includes(REPORT_NOTE) || ENVELOPE_START.test(text);
  if (!hasMarkers) return false;
  return stripLeakedSystemHarnessMessages(text).length === 0;
}
