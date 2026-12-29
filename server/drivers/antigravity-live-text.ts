import {
  HELD_SECRET_MASK,
  redactCredentialsInPrefix,
  redactCredentialsInText,
  scrubHeldCredentials,
  scrubHeldWords,
} from "../../shared/redact.ts";

const MAX_LIVE_TEXT = 4_000;
const RAW_LIVE_OVERLAP = 512;
const RAW_ACTIVE_SECRET_KEEP = 256;
const OPEN_PEM_TAIL_KEEP = 64;
const OPEN_PEM_COMPACT_THRESHOLD = 256;

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;
const REDACTED_MARKER_RE = /«redacted \d+ chars»/g;
const TRAILING_REDACTED_MARKER_RE = /«redacted (\d+) chars»(\.{0,8})$/;
const URL_SCHEME_TAIL_RE = /[A-Za-z][A-Za-z0-9+.-]{0,31}$/;
const URL_AUTHORITY_STOP_RE = /[\s/@'"]/;

export interface LiveTextBuffer {
  liveText: string;
  redactedPrefix: string;
  rawTail: string;
  contextLead: string;
}

export function createLiveTextBuffer(): LiveTextBuffer {
  return { liveText: "", redactedPrefix: "", rawTail: "", contextLead: "" };
}

export function hasLiveText(buffer: LiveTextBuffer): boolean {
  return buffer.liveText.length > 0 || buffer.redactedPrefix.length > 0 || buffer.rawTail.length > 0 || buffer.contextLead.length > 0;
}

export function clearLiveText(buffer: LiveTextBuffer): void {
  buffer.liveText = "";
  buffer.redactedPrefix = "";
  buffer.rawTail = "";
  buffer.contextLead = "";
}

function findOpenPemBlock(text: string): { start: number; header: string } | undefined {
  for (PEM_BEGIN_RE.lastIndex = 0; ;) {
    const begin = PEM_BEGIN_RE.exec(text);
    if (!begin) return undefined;
    PEM_END_RE.lastIndex = PEM_BEGIN_RE.lastIndex;
    const end = PEM_END_RE.exec(text);
    if (!end) return { start: begin.index, header: begin[0] };
    PEM_BEGIN_RE.lastIndex = PEM_END_RE.lastIndex;
  }
}

function findLastRedactionEnd(text: string): number {
  let end = -1;
  REDACTED_MARKER_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = REDACTED_MARKER_RE.exec(text)); ) {
    end = m.index + m[0].length;
  }
  const heldAt = text.lastIndexOf(HELD_SECRET_MASK);
  if (heldAt >= 0) end = Math.max(end, heldAt + HELD_SECRET_MASK.length);
  return end;
}

function sliceRedactedLead(prefix: string, maxChars: number): { commit: string; lead: string } {
  if (prefix.length <= maxChars) return { commit: "", lead: prefix };
  let cut = prefix.length - maxChars;
  REDACTED_MARKER_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = REDACTED_MARKER_RE.exec(prefix)); ) {
    const end = m.index + m[0].length;
    if (m.index < cut && cut < end) {
      cut = end;
      break;
    }
    if (m.index >= cut) break;
  }
  return { commit: prefix.slice(0, cut), lead: prefix.slice(cut) };
}

// Security invariant: when compacting an overlong active secret, keep any structural
// delimiters (such as both dots and valid segment lengths of a JWT) so subsequent chunks
// and terminating whitespace continue to match redaction patterns.
function compactActiveSecret(secret: string): string {
  if (secret.length <= RAW_ACTIVE_SECRET_KEEP) return secret;
  if (secret.startsWith("eyJ")) {
    const parts = secret.split(".");
    if (parts.length <= 3) {
      return parts
        .map((part, index) => {
          if (part.length <= 32) return part;
          if (index === 2) {
            const trimmed = part.replace(/-+$/, "");
            return trimmed.length >= 8 ? trimmed.slice(-16) : part.slice(0, 16);
          }
          return part.slice(0, 16);
        })
        .join(".");
    }
  }
  return secret.slice(0, RAW_ACTIVE_SECRET_KEEP);
}

function extractUrlAuthorityContext(text: string, cut: number): string {
  if (cut <= 0) return "";
  let i = text.length - 1;
  while (i >= 0 && !URL_AUTHORITY_STOP_RE.test(text[i]!)) i -= 1;
  if (i < 2 || text[i] !== "/" || text[i - 1] !== "/" || text[i - 2] !== ":") return "";
  const sepStart = i - 2;
  const schemeWindowStart = Math.max(0, sepStart - 32);
  const schemeMatch = URL_SCHEME_TAIL_RE.exec(text.slice(schemeWindowStart, sepStart));
  if (!schemeMatch) return "";
  const schemeStart = sepStart - schemeMatch[0].length;
  if (cut <= schemeStart) return "";

  const afterScheme = i + 1;
  const authority = text.slice(afterScheme);
  const colonIdx = authority.indexOf(":");
  if (colonIdx === 0) return "";
  if (colonIdx > 0) {
    const passwordPart = authority.slice(colonIdx + 1);
    if (passwordPart.includes("«") || passwordPart.includes("»")) return "";
  }

  if (cut <= sepStart) return "a";
  if (cut === sepStart + 1) return "a:";
  if (cut === sepStart + 2) return "a:/";
  if (colonIdx > 0) {
    const colonAbs = afterScheme + colonIdx;
    if (cut === colonAbs) return "a://u";
    if (cut > colonAbs) return "a://u:";
  }
  return "a://";
}

function stripContextLead(text: string, contextLead: string): string {
  if (!contextLead) return text;
  return text.startsWith(contextLead) ? text.slice(contextLead.length) : text;
}

// Security invariant: redact combined raw chunks before slicing, keep structural labels
// word-unmasked in internal recognition state, and never retain a decapitated raw secret prefix.
export function appendLiveTextChunk(buffer: LiveTextBuffer, chunk: string): string {
  const prevContext = buffer.contextLead;
  const combinedRaw = buffer.rawTail + chunk;
  const credScrubbed = scrubHeldCredentials(combinedRaw);
  const recogInput = prevContext + credScrubbed;
  const recogRedacted = redactCredentialsInPrefix(recogInput);
  const visibleRedacted = stripContextLead(recogRedacted, prevContext);
  const displayTail = scrubHeldWords(visibleRedacted);
  const next = scrubHeldWords((buffer.redactedPrefix + displayTail).slice(-MAX_LIVE_TEXT));
  const commitPrefix = (text: string): void => {
    if (text.length > 0) buffer.redactedPrefix = (buffer.redactedPrefix + scrubHeldWords(text)).slice(-MAX_LIVE_TEXT);
  };

  const openPem = findOpenPemBlock(credScrubbed);
  if (openPem) {
    if (openPem.start > 0) {
      const beforePem = redactCredentialsInText(prevContext + credScrubbed.slice(0, openPem.start));
      commitPrefix(stripContextLead(beforePem, prevContext));
    }
    const pemRest = credScrubbed.slice(openPem.start);
    buffer.rawTail =
      pemRest.length <= OPEN_PEM_COMPACT_THRESHOLD ? pemRest : `${openPem.header}\n${pemRest.slice(-OPEN_PEM_TAIL_KEEP)}`;
    buffer.contextLead = "";
  } else {
    const trailingMask = recogRedacted !== recogInput ? TRAILING_REDACTED_MARKER_RE.exec(recogRedacted) : null;
    if (trailingMask && !recogInput.endsWith(trailingMask[0])) {
      const maskedLen = Number(trailingMask[1]);
      const trailingDots = trailingMask[2] ?? "";
      const secretEnd = recogInput.length - trailingDots.length;
      const secretStart = Math.max(prevContext.length, secretEnd - maskedLen);
      const recogLead = recogRedacted.slice(0, trailingMask.index);
      const visibleLead = stripContextLead(recogLead, prevContext);
      const { commit, lead } = sliceRedactedLead(visibleLead, RAW_LIVE_OVERLAP);
      commitPrefix(commit);
      buffer.contextLead = extractUrlAuthorityContext(recogLead, prevContext.length + commit.length);
      buffer.rawTail = lead + compactActiveSecret(recogInput.slice(secretStart, secretEnd)) + trailingDots;
    } else {
      const lastMaskEnd = visibleRedacted !== combinedRaw ? findLastRedactionEnd(visibleRedacted) : -1;
      if (lastMaskEnd > 0) {
        const afterMask = visibleRedacted.slice(lastMaskEnd);
        const commitEnd = afterMask.length > RAW_LIVE_OVERLAP ? visibleRedacted.length - RAW_LIVE_OVERLAP : lastMaskEnd;
        commitPrefix(visibleRedacted.slice(0, commitEnd));
        buffer.rawTail = visibleRedacted.slice(commitEnd);
        buffer.contextLead = extractUrlAuthorityContext(recogRedacted, prevContext.length + commitEnd);
      } else if (credScrubbed.length > RAW_LIVE_OVERLAP) {
        const commitEnd = credScrubbed.length - RAW_LIVE_OVERLAP;
        commitPrefix(credScrubbed.slice(0, commitEnd));
        buffer.rawTail = credScrubbed.slice(commitEnd);
        buffer.contextLead = extractUrlAuthorityContext(recogInput, prevContext.length + commitEnd);
      } else {
        buffer.rawTail = credScrubbed;
        buffer.contextLead = extractUrlAuthorityContext(recogInput, prevContext.length);
      }
    }
  }

  buffer.liveText = next;
  return next;
}
