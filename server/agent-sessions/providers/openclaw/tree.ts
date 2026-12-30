// OpenClaw transcript JSONL fast-path parser, active-branch tree resolver, and message extractor.
import { redactSecretsInText } from "../../../../shared/redact.ts";
import {
  asRecord,
  formatProviderModel,
  oneLine,
  parseJsonObject,
  parseTimestampMs,
  readJsonObjectMembers,
  stringField,
  topLevelHeadPrefix,
  topLevelScalarTail,
  type JsonRow,
} from "../../io.ts";
import type { AgentSessionMessage } from "../../types.ts";
import { buildToolActivity, extractStandardContentText } from "../provider-helpers.ts";

const MAX_HOPS = 20_000;
const PREVIEW_CHARS = 160;

const B_COLON_SP = Buffer.from('": ');
const B_TYPE_TEXT = Buffer.from('"type":"text"');
const B_TYPE_TEXT_SP = Buffer.from('"type": "text"');
const B_INPUT_TEXT = Buffer.from('"input_text"');
const B_OUTPUT_TEXT = Buffer.from('"output_text"');
const B_TOOL_RESULT = Buffer.from('"toolResult"');

const RE_TOP_TYPE = /"type"\s*:\s*"([^"]+)"/;
const RE_ID = /"id"\s*:\s*"([^"]+)"/;
const RE_PARENT_ID = /"parentId"\s*:\s*(?:"([^"]+)"|(null))/;
const RE_TIMESTAMP = /"timestamp"\s*:\s*(?:"([^"]+)"|(\d+(?:\.\d+)?))/;
const RE_APPEND_MODE = /"appendMode"\s*:\s*"([^"]+)"/;
const RE_ROLE_TOOL_RESULT = /"role"\s*:\s*"toolResult"/;
const RE_ROLE_ASSISTANT = /"role"\s*:\s*"assistant"/;
const RE_MODEL = /"model"\s*:\s*"([^"]+)"/;
const RE_PROVIDER = /"provider"\s*:\s*"([^"]+)"/;
const OPENCLAW_LINK_KEYS = new Set(["type", "id", "parentId", "targetId", "appendParentId", "appendMode", "timestamp"]);

const CANONICAL_ENTRY_TYPES = new Set([
  "message",
  "thinking_level_change",
  "model_change",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "session_info",
]);

interface TreeNode {
  id: string;
  parentId: string | null;
  row: JsonRow;
  index: number;
  isLeafControl: boolean;
}

function extractOpenClawEdgeLinkRow(
  headTop: string,
  tailTop: string,
  rowType: string,
  model?: string | null,
): JsonRow | null {
  const idMatch = RE_ID.exec(headTop) ?? RE_ID.exec(tailTop);
  if (!idMatch) return null;
  const row: JsonRow = { type: rowType, id: idMatch[1]! };
  const parentMatch = RE_PARENT_ID.exec(headTop) ?? RE_PARENT_ID.exec(tailTop);
  if (parentMatch) row.parentId = parentMatch[1] ?? null;
  else if (headTop.includes('"parentId"') || tailTop.includes('"parentId"')) return null;
  const tsMatch = RE_TIMESTAMP.exec(headTop) ?? RE_TIMESTAMP.exec(tailTop);
  if (tsMatch) row.timestamp = tsMatch[1] ?? Number(tsMatch[2]);
  const modeMatch = RE_APPEND_MODE.exec(headTop) ?? RE_APPEND_MODE.exec(tailTop);
  if (modeMatch) row.appendMode = modeMatch[1]!;
  if (model) row.message = { role: "assistant", model, content: [] };
  return row;
}

function parseLinkOnlyMembers(line: string, fallbackType: string, model?: string | null): JsonRow | undefined {
  const members = readJsonObjectMembers(line, OPENCLAW_LINK_KEYS);
  if (!members) return undefined;
  const row: JsonRow = { type: fallbackType };
  for (const [key, raw] of members) {
    try { row[key] = JSON.parse(raw); } catch {}
  }
  if (model) row.message = { role: "assistant", model, content: [] };
  return row;
}

function messageOf(row: JsonRow): JsonRow | undefined {
  return row.type === "message" ? asRecord(row.message) : undefined;
}

export function displayTextOf(row: JsonRow): { role: "user" | "bot"; text: string } | null {
  if (row.type === "custom_message") {
    if (row.display === false) return null;
    const text = extractStandardContentText(row.content);
    return text ? { role: "bot", text } : null;
  }
  const msg = messageOf(row);
  if (!msg) return null;
  const role = msg.role;
  if (role !== "user" && role !== "assistant") return null;
  const text = extractStandardContentText(msg.content);
  if (!text) return null;
  return { role: role === "user" ? "user" : "bot", text };
}

export function modelOfRow(row: JsonRow): string | null {
  if (row.type === "model_change") {
    return formatProviderModel(stringField(row, "provider"), stringField(row, "modelId", "model"));
  }
  const msg = messageOf(row);
  if (msg?.role === "assistant") {
    return formatProviderModel(stringField(msg, "provider"), stringField(msg, "model"));
  }
  return null;
}

/**
 * Inspects at most 1.5 KB of top-level prefix/suffix and runs SIMD `Buffer.indexOf` checks to avoid decoding huge
 * `toolResult` or tool-only assistant payloads during `textOnly` FTS5 indexing while keeping tree links intact.
 */
export function parseOpenClawTranscriptLineBuffer(lineBuf: Buffer, textOnly: boolean): JsonRow | undefined {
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
    if (type === "thinking_level_change" || type === "custom" || type === "label" || type === "branch_summary") {
      const fast = extractOpenClawEdgeLinkRow(headTop, tailTop, type);
      if (fast) return fast;
      const link = parseLinkOnlyMembers(lineBuf.toString("utf8"), type);
      if (link) return link;
    }
    if (textOnly && type === "message") {
      if (RE_ROLE_TOOL_RESULT.test(headText) || (lineBuf.indexOf(B_TOOL_RESULT) >= 0 && lineBuf.indexOf(B_TYPE_TEXT) < 0)) {
        const fast = RE_ROLE_TOOL_RESULT.test(headText) ? extractOpenClawEdgeLinkRow(headTop, tailTop, "message") : null;
        if (fast) return fast;
        const line = lineBuf.toString("utf8");
        if (line.includes('"role":"toolResult"') || line.includes('"role": "toolResult"')) {
          const link = parseLinkOnlyMembers(line, "message");
          if (link) return link;
        }
      }
      const allowSpaced = lineBuf.subarray(0, Math.min(len, 128)).indexOf(B_COLON_SP) >= 0;
      const hasTextBlock =
        lineBuf.indexOf(B_TYPE_TEXT) >= 0
        || (allowSpaced && lineBuf.indexOf(B_TYPE_TEXT_SP) >= 0)
        || lineBuf.indexOf(B_INPUT_TEXT) >= 0
        || lineBuf.indexOf(B_OUTPUT_TEXT) >= 0;
      if (!hasTextBlock && RE_ROLE_ASSISTANT.test(headText)) {
        const mMatch = RE_MODEL.exec(headText);
        const pMatch = RE_PROVIDER.exec(headText);
        const model = mMatch ? formatProviderModel(pMatch?.[1] ?? "", mMatch[1]!) : null;
        const fast = extractOpenClawEdgeLinkRow(headTop, tailTop, "message", model);
        if (fast) return fast;
        const link = parseLinkOnlyMembers(lineBuf.toString("utf8"), "message", model);
        if (link) return link;
      }
    }
  }
  return parseJsonObject(lineBuf.toString("utf8"));
}

export function parseOpenClawSummaryLines(lines: readonly string[]): JsonRow[] {
  const rows: JsonRow[] = [];
  for (const line of lines) {
    if (!line) continue;
    if (line.length >= 1024) {
      const head = line.slice(0, 512);
      const typeMatch = RE_TOP_TYPE.exec(head);
      if (typeMatch) {
        const type = typeMatch[1]!;
        if (type === "thinking_level_change" || type === "custom" || type === "label" || type === "branch_summary") continue;
        if (type === "message" && RE_ROLE_TOOL_RESULT.test(head)) continue;
      }
    }
    const row = parseJsonObject(line);
    if (row) rows.push(row);
  }
  return rows;
}

export function sessionHeader(rows: readonly JsonRow[]): { cwd: string | null; createdAt: number | null } {
  let cwd: string | null = null;
  let createdAt: number | null = null;
  for (const row of rows) {
    if (createdAt === null) createdAt = parseTimestampMs(row.timestamp);
    if (row.type === "session" && !cwd) {
      const dir = stringField(row, "cwd");
      if (dir) cwd = dir;
    }
    if (cwd && createdAt !== null) break;
  }
  return { cwd, createdAt };
}

export function latestSessionName(rows: readonly JsonRow[]): string {
  let name = "";
  for (const row of rows) {
    if (row.type === "session_info") {
      name = stringField(row, "name");
    }
  }
  return name;
}

export function previewOf(rows: readonly JsonRow[]): { preview: string; previewRole: "user" | "bot" | null; model: string | null } {
  let preview = "";
  let previewRole: "user" | "bot" | null = null;
  let model: string | null = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (!model) model = modelOfRow(row);
    if (!preview) {
      const display = displayTextOf(row);
      if (display) {
        preview = oneLine(redactSecretsInText(display.text), PREVIEW_CHARS);
        previewRole = display.role;
      }
    }
    if (preview && model) break;
  }
  return { preview, previewRole, model };
}

/**
 * Resolves OpenClaw's active transcript branch in file order, including `type: "leaf"` navigation controls,
 * `appendMode: "side"` exclusions, and parentless legacy canonical rows.
 */
export function resolveOpenClawActiveChain(rows: readonly JsonRow[]): JsonRow[] {
  const nodes = new Map<string, TreeNode>();
  const invalidLeafIds = new Set<string>();
  const displayableLeaves: Array<{ id: string; at: number; index: number }> = [];
  let activeLeafId: string | null = null;
  let appendParentId: string | null = null;
  let hasExplicitLeaf = false;

  const normalizeParent = (parentId: string | null): string | null => {
    const seen = new Set<string>();
    let current = parentId;
    while (current !== null) {
      if (seen.has(current)) return current;
      seen.add(current);
      const node = nodes.get(current);
      if (!node || !node.isLeafControl) return current;
      current = node.parentId;
    }
    return null;
  };

  rows.forEach((row, index) => {
    if (row.type === "session") return;
    const type = typeof row.type === "string" ? row.type : "";
    const id = stringField(row, "id");
    if (!id) return;
    const sideAppend = row.appendMode === "side";

    if (type === "leaf" && Object.hasOwn(row, "parentId")) {
      const targetId = row.targetId === null ? null : stringField(row, "targetId") || undefined;
      const nextAppend = row.appendParentId === undefined
        ? targetId
        : row.appendParentId === null
          ? null
          : stringField(row, "appendParentId") || undefined;
      const known = (candidate: string | null | undefined) =>
        candidate === null || (typeof candidate === "string" && nodes.has(candidate) && !invalidLeafIds.has(candidate));
      if (targetId === undefined || nextAppend === undefined || !known(targetId) || !known(nextAppend)) {
        invalidLeafIds.add(id);
        return;
      }
      const normTarget = normalizeParent(targetId);
      const normAppend = normalizeParent(nextAppend);
      nodes.set(id, { id, parentId: normTarget, row, index, isLeafControl: true });
      if (!sideAppend) {
        activeLeafId = normTarget;
        hasExplicitLeaf = true;
      }
      appendParentId = normAppend;
      return;
    }

    if (!CANONICAL_ENTRY_TYPES.has(type)) return;
    const rawParent = Object.hasOwn(row, "parentId")
      ? (row.parentId === null ? null : stringField(row, "parentId") || null)
      : appendParentId;
    const parentId = normalizeParent(rawParent);
    nodes.set(id, { id, parentId, row, index, isLeafControl: false });
    appendParentId = id;
    if (!sideAppend) activeLeafId = id;
    if (displayTextOf(row)) {
      displayableLeaves.push({ id, at: parseTimestampMs(row.timestamp) ?? 0, index });
    }
  });

  if (!nodes.size) return [...rows];

  const walkBranch = (leafId: string): JsonRow[] => {
    const chain: JsonRow[] = [];
    const seen = new Set<string>();
    let current: string | null = leafId;
    for (let hops = 0; current && hops < MAX_HOPS; hops += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const node = nodes.get(current);
      if (!node) break;
      if (!node.isLeafControl) chain.push(node.row);
      current = node.parentId;
    }
    return chain.reverse();
  };

  if (activeLeafId) {
    const chain = walkBranch(activeLeafId);
    if (chain.some((row) => displayTextOf(row) !== null) || hasExplicitLeaf) return chain;
  }

  if (displayableLeaves.length) {
    displayableLeaves.sort((a, b) => b.at - a.at || b.index - a.index);
    return walkBranch(displayableLeaves[0]!.id);
  }
  return [];
}

export function extractOpenClawChainMessages(
  chain: readonly JsonRow[],
  fallbackAt: number,
  textOnly: boolean,
): AgentSessionMessage[] {
  let compactionIdx = -1;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (chain[i]!.type === "compaction") { compactionIdx = i; break; }
  }
  let compactionAt: number | null = null;
  let keptRows: readonly JsonRow[] = chain;
  if (compactionIdx >= 0) {
    const compactionRow = chain[compactionIdx]!;
    compactionAt = parseTimestampMs(compactionRow.timestamp) ?? fallbackAt;
    const firstKeptId = stringField(compactionRow, "firstKeptEntryId");
    const firstKeptIdx = firstKeptId ? chain.findIndex((row) => stringField(row, "id") === firstKeptId) : -1;
    const startIdx = firstKeptIdx >= 0 ? firstKeptIdx : compactionIdx + 1;
    keptRows = chain.slice(startIdx).filter((row) => row !== compactionRow);
  }

  const toolResults = new Map<string, { output?: string; ok: boolean }>();
  if (!textOnly) {
    for (const row of keptRows) {
      const msg = messageOf(row);
      if (msg?.role === "toolResult") {
        const callId = stringField(msg, "toolCallId", "tool_use_id");
        if (callId) {
          const text = extractStandardContentText(msg.content);
          toolResults.set(callId, {
            ...(text ? { output: text } : {}),
            ok: msg.isError !== true,
          });
        }
      }
    }
  }

  const messages: AgentSessionMessage[] = [];
  if (compactionAt !== null) {
    messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at: compactionAt });
  }
  for (const row of keptRows) {
    const at = parseTimestampMs(row.timestamp) ?? fallbackAt;
    if (row.type === "custom_message") {
      if (row.display === false) continue;
      const text = redactSecretsInText(extractStandardContentText(row.content));
      if (text) messages.push({ role: "bot", kind: "text", text, at });
      continue;
    }
    const msg = messageOf(row);
    if (!msg) continue;
    const role = msg.role;
    if (role === "user") {
      const text = redactSecretsInText(extractStandardContentText(msg.content));
      if (text) messages.push({ role: "user", kind: "text", text, at });
      continue;
    }
    if (role === "assistant") {
      const content = msg.content;
      if (typeof content === "string") {
        const text = redactSecretsInText(content.trim());
        if (text) messages.push({ role: "bot", kind: "text", text, at });
        continue;
      }
      if (!Array.isArray(content)) continue;
      let textBuf: string[] = [];
      const flush = () => {
        if (!textBuf.length) return;
        const joined = redactSecretsInText(textBuf.join("\n").trim());
        textBuf = [];
        if (joined) messages.push({ role: "bot", kind: "text", text: joined, at });
      };
      for (const part of content) {
        const block = asRecord(part);
        if (!block) continue;
        if (
          (block.type === "text" || block.type === "output_text")
          && typeof block.text === "string"
        ) {
          textBuf.push(block.text);
        } else if (!textOnly && (block.type === "toolCall" || block.type === "tool_use")) {
          flush();
          const callId = stringField(block, "id");
          const result = callId ? toolResults.get(callId) : undefined;
          messages.push({
            role: "bot",
            kind: "activity",
            tool: buildToolActivity({
              name: stringField(block, "name") || "tool",
              args: block.arguments ?? block.input,
              ...(result?.output === undefined ? {} : { output: result.output }),
              ...(result === undefined ? {} : { ok: result.ok }),
            }),
            at,
          });
        }
      }
      flush();
    }
  }
  return messages;
}
