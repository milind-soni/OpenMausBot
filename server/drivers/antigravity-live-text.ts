import { HELD_SECRET_MASK, redactSecretsInPrefix, redactSecretsInText, scrubHeldSecrets } from "../../shared/redact.ts";

const MAX_LIVE_TEXT = 4_000;
const RAW_LIVE_OVERLAP = 512;
const RAW_ACTIVE_SECRET_KEEP = 256;
const OPEN_PEM_TAIL_KEEP = 64;
const OPEN_PEM_COMPACT_THRESHOLD = 256;

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;
const REDACTED_MARKER_RE = /«redacted \d+ chars»/g;
const TRAILING_REDACTED_MARKER_RE = /«redacted (\d+) chars»(\.{0,8})$/;

export interface LiveTextBuffer {
  liveText: string;
  redactedPrefix: string;
  rawTail: string;
}

export function createLiveTextBuffer(): LiveTextBuffer {
  return { liveText: "", redactedPrefix: "", rawTail: "" };
}

export function hasLiveText(buffer: LiveTextBuffer): boolean {
  return buffer.liveText.length > 0 || buffer.redactedPrefix.length > 0 || buffer.rawTail.length > 0;
}

export function clearLiveText(buffer: LiveTextBuffer): void {
  buffer.liveText = "";
  buffer.redactedPrefix = "";
  buffer.rawTail = "";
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

// Security invariant: redact combined raw chunks before slicing and never retain a decapitated
// raw secret prefix across compaction boundaries.
export function appendLiveTextChunk(buffer: LiveTextBuffer, chunk: string): string {
  const combinedRaw = buffer.rawTail + chunk;
  const scrubbedRaw = scrubHeldSecrets(combinedRaw);
  const redactedTail = redactSecretsInPrefix(scrubbedRaw);
  const next = (buffer.redactedPrefix + redactedTail).slice(-MAX_LIVE_TEXT);
  const commitPrefix = (text: string): void => {
    if (text.length > 0) buffer.redactedPrefix = (buffer.redactedPrefix + text).slice(-MAX_LIVE_TEXT);
  };

  const openPem = findOpenPemBlock(scrubbedRaw);
  if (openPem) {
    if (openPem.start > 0) commitPrefix(redactSecretsInText(scrubbedRaw.slice(0, openPem.start)));
    const pemRest = scrubbedRaw.slice(openPem.start);
    buffer.rawTail =
      pemRest.length <= OPEN_PEM_COMPACT_THRESHOLD ? pemRest : `${openPem.header}\n${pemRest.slice(-OPEN_PEM_TAIL_KEEP)}`;
  } else {
    const trailingMask = redactedTail !== scrubbedRaw ? TRAILING_REDACTED_MARKER_RE.exec(redactedTail) : null;
    if (trailingMask && !scrubbedRaw.endsWith(trailingMask[0])) {
      const maskedLen = Number(trailingMask[1]);
      const trailingDots = trailingMask[2] ?? "";
      const secretEnd = scrubbedRaw.length - trailingDots.length;
      const secretStart = Math.max(0, secretEnd - maskedLen);
      const { commit, lead } = sliceRedactedLead(redactedTail.slice(0, trailingMask.index), RAW_LIVE_OVERLAP);
      commitPrefix(commit);
      buffer.rawTail = lead + compactActiveSecret(scrubbedRaw.slice(secretStart, secretEnd)) + trailingDots;
    } else {
      const lastMaskEnd = redactedTail !== combinedRaw ? findLastRedactionEnd(redactedTail) : -1;
      if (lastMaskEnd > 0) {
        const afterMask = redactedTail.slice(lastMaskEnd);
        commitPrefix(
          afterMask.length > RAW_LIVE_OVERLAP
            ? redactedTail.slice(0, lastMaskEnd) + afterMask.slice(0, -RAW_LIVE_OVERLAP)
            : redactedTail.slice(0, lastMaskEnd),
        );
        buffer.rawTail = afterMask.length > RAW_LIVE_OVERLAP ? afterMask.slice(-RAW_LIVE_OVERLAP) : afterMask;
      } else if (scrubbedRaw.length > RAW_LIVE_OVERLAP) {
        commitPrefix(scrubbedRaw.slice(0, -RAW_LIVE_OVERLAP));
        buffer.rawTail = scrubbedRaw.slice(-RAW_LIVE_OVERLAP);
      } else {
        buffer.rawTail = scrubbedRaw;
      }
    }
  }

  buffer.liveText = next;
  return next;
}
