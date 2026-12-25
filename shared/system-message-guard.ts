// Guards against internal runtime harness notifications leaking into user-facing
// assistant responses. When background tasks or subagents finish, ACP runtimes
// (like Google Antigravity or Anthropic harness) inject notifications into the model
// context using <SYSTEM_MESSAGE> wrappers. Confused or echoing models can sometimes
// regurgitate these blocks into the assistant message stream.

const PREAMBLE_REGEX = /^(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n?/gim;
const SYSTEM_TAG_BLOCK_REGEX = /(?:(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n*)?<SYSTEM_(?:MESSAGE|NOTIFICATION)>[\s\S]*?<\/SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;
const UNCLOSED_SYSTEM_TAG_REGEX = /(?:(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n*)?<SYSTEM_(?:MESSAGE|NOTIFICATION)>[\s\S]*$/gi;
const ORPHANED_TAG_REGEX = /<\/?SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;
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
    const digest = line.slice("[What ".length, -1);
    // Harness digests name an actor ("Scout did this run: ...") or use "this run did:".
    // First-person subjects ("I did this run: I ran five miles") are ordinary prose, not digests.
    // The subject is compared as a whole so names like "I.T." (a bot profile name) stay digests:
    // \b would match inside them (between "I" and ".").
    if (digest.startsWith("this run did: ")) return false;
    const subject = /^([^:\n]*?) did (?:in an earlier turn|in this turn|this run|in this run|in earlier turns): /.exec(digest)?.[1];
    if (subject === undefined) return true;
    // Only an exact first-person subject is ordinary prose; anything else (names
    // like "Scout" or "I.T.") is an echoed harness digest and goes.
    return /^(?:i|we)$/i.test(subject.trim());
  }).join("");
}

/** Strips leaked harness system messages and prompt injection preambles from text. */
export function stripLeakedSystemHarnessMessages(text: string | null | undefined): string {
  if (!text || typeof text !== "string") return "";
  let result = text.replace(SYSTEM_TAG_BLOCK_REGEX, "");
  result = result.replace(UNCLOSED_SYSTEM_TAG_REGEX, "");
  result = result.replace(PREAMBLE_REGEX, "");
  result = result.replace(ORPHANED_TAG_REGEX, "");
  result = stripDigests(result);
  return result.trim();
}

/** Returns true if the message text consists entirely of leaked system harness messages. */
export function isPureLeakedSystemHarnessMessage(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  const hasMarkers = /<SYSTEM_(?:MESSAGE|NOTIFICATION)>/i.test(text) || /The following is a <SYSTEM_/i.test(text) || text.includes("[What ");
  if (!hasMarkers) return false;
  return stripLeakedSystemHarnessMessages(text).length === 0;
}
