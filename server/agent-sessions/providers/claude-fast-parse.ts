import { parseJsonObject, readJsonObjectMembers, topLevelHeadPrefix, topLevelScalarTail, type JsonRow } from "../io.ts";

const B_COLON_SP = Buffer.from('": ');
const B_TYPE_TEXT = Buffer.from('"type":"text"');
const B_TYPE_TEXT_SP = Buffer.from('"type": "text"');
const B_QUEUED_CMD = Buffer.from("queued_command");

const RE_NOISE_TYPE = /"type"\s*:\s*"(?:api-request(?:-blob|-shape|-route|-start|-end|-error)?|atis-latch|call-(?:started|finished)|tools-used|cost-state|mode|permission-mode|session-owner|pr-link|file-history-(?:snapshot|delta)|queue-operation)"/;
const RE_SUMMARY_SKIP_TYPE = /"type"\s*:\s*"(?:api-request(?:-blob|-shape|-route|-start|-end|-error)?|atis-latch|call-(?:started|finished)|tools-used|cost-state|mode|permission-mode|session-owner|pr-link|file-history-(?:snapshot|delta)|queue-operation|last-prompt|progress)"/;
const RE_TOP_TYPE = /"type"\s*:\s*"([^"]+)"/;
const RE_UUID = /"uuid"\s*:\s*"([^"]+)"/;
const RE_PARENT_UUID = /"parentUuid"\s*:\s*(?:"([^"]+)"|(null))/;
const RE_CWD = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const RE_TIMESTAMP = /"timestamp"\s*:\s*"([^"]+)"/;
const RE_MODEL = /"model"\s*:\s*"([^"]+)"/;
const RE_SIDECHAIN_TRUE = /"isSidechain"\s*:\s*true\b/;
const RE_PTU_NULL = /"parent_tool_use_id"\s*:\s*null\b/;

const SUMMARY_FIELDS: ReadonlySet<string> = new Set([
  "type", "subtype", "cwd", "relocatedCwd", "timestamp", "isSidechain", "parent_tool_use_id", "isMeta",
  "isCompactSummary", "isApiErrorMessage", "is_api_error_message", "error", "apiError", "api_error",
  "apiErrorStatus", "api_error_status", "closesQuietTurn", "local_command_source", "local_command_run", "commandRun",
  "customTitle", "aiTitle", "agentName", "summary", "message", "attachment",
]);
const SYNTHETIC_PRESENCE_FIELDS: ReadonlySet<string> = new Set([
  "local_command_source", "local_command_run", "commandRun",
]);

function extractEdgeLinkRow(
  headTop: string,
  tailTop: string,
  headText: string,
  rowType: string,
  includeModel: boolean,
): JsonRow | null {
  if (
    headTop.includes('"logicalParentUuid"')
    || tailTop.includes('"logicalParentUuid"')
    || RE_SIDECHAIN_TRUE.test(headTop)
    || RE_SIDECHAIN_TRUE.test(tailTop)
  ) {
    return null;
  }
  if (
    (headTop.includes('"parent_tool_use_id"') && !RE_PTU_NULL.test(headTop))
    || (tailTop.includes('"parent_tool_use_id"') && !RE_PTU_NULL.test(tailTop))
  ) {
    return null;
  }

  const uMatch = RE_UUID.exec(tailTop) ?? RE_UUID.exec(headTop);
  if (!uMatch) return null;

  const row: JsonRow = { type: rowType, uuid: uMatch[1]! };
  const pMatch = RE_PARENT_UUID.exec(headTop) ?? RE_PARENT_UUID.exec(tailTop);
  if (pMatch) row.parentUuid = pMatch[1] ?? null;
  else if (headTop.includes('"parentUuid"') || tailTop.includes('"parentUuid"')) return null;

  const cwdMatch = RE_CWD.exec(headTop) ?? RE_CWD.exec(tailTop);
  if (cwdMatch) {
    try { row.cwd = JSON.parse(`"${cwdMatch[1]!}"`); } catch { /* ignore */ }
  }
  const tsMatch = RE_TIMESTAMP.exec(tailTop) ?? RE_TIMESTAMP.exec(headTop);
  if (tsMatch) row.timestamp = tsMatch[1]!;

  if (includeModel) {
    const msgAt = headText.indexOf('"message"');
    if (msgAt >= 0) {
      const mMatch = RE_MODEL.exec(headText.slice(msgAt, msgAt + 400));
      if (mMatch) row.message = { role: "assistant", model: mMatch[1]!, content: [] };
    }
  }
  return row;
}

/**
 * Parses one JSONL line directly from a UTF-8 Buffer slice without decoding skipped/link-only payloads.
 * Inspects only the guaranteed top-level scalar prefix and suffix (<= 1.5 KB total) for noise/attachment/progress
 * rows, and performs at most one SIMD `Buffer.indexOf` scan for `"type":"text"` on large user/assistant lines.
 */
export function parseClaudeTranscriptLineBuffer(lineBuf: Buffer, textOnly: boolean): JsonRow | undefined {
  const len = lineBuf.length;
  if (len < 512) return parseJsonObject(lineBuf.toString("utf8"));

  const headLen = Math.min(len, 768);
  const headText = lineBuf.toString("utf8", 0, headLen);
  const tailText = len > 768 ? lineBuf.toString("utf8", len - 768, len) : "";
  const headTop = topLevelHeadPrefix(headText);
  const tailTop = tailText ? topLevelScalarTail(tailText) : "";

  const typeMatch = RE_TOP_TYPE.exec(headTop) ?? (tailTop ? RE_TOP_TYPE.exec(tailTop) : null);
  if (typeMatch) {
    const type = typeMatch[1]!;
    if (RE_NOISE_TYPE.test(`"type":"${type}"`) && !headTop.includes('"parentUuid"') && !tailTop.includes('"uuid"') && !headTop.includes('"uuid"')) {
      return undefined;
    }
    if (type === "attachment") {
      const hasQueued = headText.includes('"attachment"')
        ? headText.includes("queued_command")
        : lineBuf.indexOf(B_QUEUED_CMD) >= 0;
      if (!hasQueued) {
        const link = extractEdgeLinkRow(headTop, tailTop, headText, "attachment", false);
        if (link) return link;
      }
      return parseJsonObject(lineBuf.toString("utf8"));
    }
    if (type === "progress") {
      const link = extractEdgeLinkRow(headTop, tailTop, headText, "progress", false);
      if (link) return link;
      return parseJsonObject(lineBuf.toString("utf8"));
    }
    if (textOnly && type === "assistant") {
      const allowSpaced = lineBuf.subarray(0, Math.min(len, 128)).indexOf(B_COLON_SP) >= 0;
      const hasArr = headText.includes('"content":[') || (allowSpaced && headText.includes('"content": ['));
      if (hasArr && lineBuf.indexOf(B_TYPE_TEXT) < 0 && (!allowSpaced || lineBuf.indexOf(B_TYPE_TEXT_SP) < 0)) {
        const link = extractEdgeLinkRow(headTop, tailTop, headText, "assistant", true);
        if (link) return link;
      }
      return parseJsonObject(lineBuf.toString("utf8"));
    }
    if (textOnly && type === "user") {
      const allowSpaced = lineBuf.subarray(0, Math.min(len, 128)).indexOf(B_COLON_SP) >= 0;
      const hasToolResult = (headText.includes('"content":[') || (allowSpaced && headText.includes('"content": [')))
        && (headText.includes('"tool_result"') || headText.includes('"tool_use_id"'));
      if (hasToolResult && lineBuf.indexOf(B_TYPE_TEXT) < 0 && (!allowSpaced || lineBuf.indexOf(B_TYPE_TEXT_SP) < 0)) {
        const link = extractEdgeLinkRow(headTop, tailTop, headText, "user", false);
        if (link) return link;
      }
      return parseJsonObject(lineBuf.toString("utf8"));
    }
  }
  return parseJsonObject(lineBuf.toString("utf8"));
}

/** Fast edge-line parser used during summary scans (`coldList`); skips noise and non-text tool payloads. */
export function parseClaudeSummaryRow(line: string): JsonRow | undefined {
  const len = line.length;
  if (len >= 256) {
    const head = len > 768 ? line.slice(0, 768) : line;
    const tail = len > 768 ? line.slice(len - 768) : "";
    const headTop = topLevelHeadPrefix(head);
    const tailTop = tail ? topLevelScalarTail(tail) : "";
    const typeMatch = RE_TOP_TYPE.exec(headTop) ?? (tailTop ? RE_TOP_TYPE.exec(tailTop) : null);
    if (typeMatch) {
      const type = typeMatch[1]!;
      if (RE_SUMMARY_SKIP_TYPE.test(`"type":"${type}"`)) return undefined;
      if (type === "attachment") {
        const hasQueued = head.includes('"attachment"') ? head.includes("queued_command") : line.includes("queued_command");
        if (!hasQueued) {
          const cwdMatch = RE_CWD.exec(headTop) ?? RE_CWD.exec(tailTop);
          const tsMatch = RE_TIMESTAMP.exec(tailTop) ?? RE_TIMESTAMP.exec(headTop);
          const row: JsonRow = { type: "attachment" };
          if (cwdMatch) { try { row.cwd = JSON.parse(`"${cwdMatch[1]!}"`); } catch {} }
          if (tsMatch) row.timestamp = tsMatch[1]!;
          return row;
        }
      }
      if (
        len >= 2048
        && type === "user"
        && (head.includes('"content":[') || head.includes('"content": ['))
        && (head.includes('"tool_result"') || head.includes('"tool_use_id"'))
        && !line.includes('"type":"text"')
        && !line.includes('"type": "text"')
      ) {
        const cwdMatch = RE_CWD.exec(headTop) ?? RE_CWD.exec(tailTop);
        const tsMatch = RE_TIMESTAMP.exec(tailTop) ?? RE_TIMESTAMP.exec(headTop);
        const row: JsonRow = { type: "user" };
        if (cwdMatch) { try { row.cwd = JSON.parse(`"${cwdMatch[1]!}"`); } catch {} }
        if (tsMatch) row.timestamp = tsMatch[1]!;
        return row;
      }
      if (
        len >= 2048
        && type === "assistant"
        && (head.includes('"content":[') || head.includes('"content": ['))
        && !line.includes('"type":"text"')
        && !line.includes('"type": "text"')
      ) {
        const cwdMatch = RE_CWD.exec(headTop) ?? RE_CWD.exec(tailTop);
        const tsMatch = RE_TIMESTAMP.exec(tailTop) ?? RE_TIMESTAMP.exec(headTop);
        const msgAt = head.indexOf('"message"');
        const mMatch = msgAt >= 0 ? RE_MODEL.exec(head.slice(msgAt, msgAt + 400)) : null;
        const row: JsonRow = { type: "assistant" };
        if (cwdMatch) { try { row.cwd = JSON.parse(`"${cwdMatch[1]!}"`); } catch {} }
        if (tsMatch) row.timestamp = tsMatch[1]!;
        if (mMatch) row.message = { role: "assistant", model: mMatch[1]!, content: [] };
        return row;
      }
    }
  }
  if (len < 8192) return parseJsonObject(line);
  const members = readJsonObjectMembers(line, SUMMARY_FIELDS);
  if (!members) return parseJsonObject(line);
  const row: JsonRow = {};
  try {
    for (const [key, raw] of members) {
      if (key === "message" || key === "attachment") continue;
      if (SYNTHETIC_PRESENCE_FIELDS.has(key)) {
        row[key] = raw !== "null" ? true : null;
      } else if (raw.length > 512 && (key === "error" || key === "apiError" || key === "api_error")) {
        row[key] = true;
      } else {
        row[key] = JSON.parse(raw);
      }
    }
    const type = row.type;
    if ((type === "user" || type === "assistant") && members.has("message")) {
      row.message = JSON.parse(members.get("message")!);
    } else if (type === "attachment" && members.has("attachment")) {
      row.attachment = JSON.parse(members.get("attachment")!);
    }
    return row;
  } catch {
    return parseJsonObject(line);
  }
}
