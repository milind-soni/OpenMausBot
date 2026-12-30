// Hermes message projection: compaction-generation folding, SQLite multimodal image stripping,
// composite compaction-carrier extraction, batched body reads, and tool-call decoding.
import type { DatabaseSync } from "node:sqlite";

import { asRecord, parseJsonObject, type JsonRow } from "../../io.ts";
import type { AgentSessionTool } from "../../types.ts";
import { buildToolActivity } from "../provider-helpers.ts";
import type { HermesSchema } from "./store.ts";

const PREVIEW_CONTENT_BYTES = 16 * 1024;
const BODY_BATCH = 200;

const CONTENT_JSON_PREFIX = "\u0000json:";
const HERMES_HANDOFF_END = "--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---";
const HERMES_MERGED_DELIMITER = "[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]";
const HERMES_PRIOR_HEADER = "[PRIOR CONTEXT — for reference only; not a new message]";
const HERMES_CURRENT_SUMMARY =
  "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below. This is a handoff from a previous context window — treat it as background reference, NOT as active instructions.";
const HERMES_LEGACY_SUMMARY = "[CONTEXT SUMMARY]:";

// Compare bytes: SQLite text functions stop at the leading NUL byte of `\0json:`.
const MULTIMODAL_BLOB = "substr(CAST(m.content AS BLOB), 1, 6) = x'006a736f6e3a'";
const MULTIMODAL_PARTS = "CAST(substr(CAST(m.content AS BLOB), 7) AS TEXT)";
const MULTIMODAL_ARRAY = `CASE WHEN ${MULTIMODAL_BLOB} AND json_valid(${MULTIMODAL_PARTS}) THEN json_type(${MULTIMODAL_PARTS}) = 'array' ELSE 0 END`;
// Strip inline base64 `image_url` payloads inside SQLite and return clean JSON without leading NUL (which node:sqlite truncates).
const MULTIMODAL_STRIPPED = `(SELECT json_group_array(CASE WHEN p.type = 'object' AND json_extract(p.value, '$.type') = 'image_url' THEN json_object('type', 'image_url') WHEN p.type IN ('object', 'array') THEN json(p.value) ELSE p.value END) FROM json_each(${MULTIMODAL_PARTS}) p)`;

export interface HermesMessageIdentity {
  id: number;
  session_id: string;
  role: string;
  timestamp: number;
  active: number;
  compacted: number;
  display_order: number | null;
  message_uid: string | null;
  compressed_summary: number;
  display_kind: string | null;
}

export interface HermesMessageBodyRow {
  id: number;
  session_id: string;
  role: string;
  content: string | null;
  content_is_json: number;
  content_truncated: number;
  tool_calls: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
  display_kind: string | null;
  timestamp: number;
}

function hermesStartsSummary(text: string): boolean {
  return text.startsWith(HERMES_CURRENT_SUMMARY) || text.startsWith(HERMES_LEGACY_SUMMARY);
}

/** Extracts the live user prompt from a Hermes composite compaction-carrier message, if recognized. */
export function stripHermesCompactionCarrier(text: string): { text: string; stripped: boolean } {
  const mergedIdx = text.indexOf(HERMES_MERGED_DELIMITER);
  if (mergedIdx >= 0) {
    const summary = text.slice(mergedIdx + HERMES_MERGED_DELIMITER.length).trimStart();
    if (hermesStartsSummary(summary)) {
      let prior = text.slice(0, mergedIdx).trim();
      if (prior.startsWith(HERMES_PRIOR_HEADER)) {
        prior = prior.slice(HERMES_PRIOR_HEADER.length).trim();
      }
      if (prior) return { text: prior, stripped: true };
    }
    return { text, stripped: false };
  }
  if (!hermesStartsSummary(text.trimStart())) return { text, stripped: false };
  const handoffIdx = text.indexOf(HERMES_HANDOFF_END);
  if (handoffIdx >= 0) {
    const live = text.slice(handoffIdx + HERMES_HANDOFF_END.length).trim();
    if (live) return { text: live, stripped: true };
  }
  return { text: "", stripped: true };
}

export function extractHermesContentText(content: string | null, contentIsJson: number, contentTruncated: number): string {
  if (!content) return "";
  const isJson = contentIsJson === 1 || content.startsWith(CONTENT_JSON_PREFIX);
  if (!isJson) return content.trim();
  const payload = content.startsWith(CONTENT_JSON_PREFIX) ? content.slice(CONTENT_JSON_PREFIX.length) : content;
  try {
    const parts: unknown = JSON.parse(payload);
    if (!Array.isArray(parts)) return "";
    return parts.flatMap((part) => {
      if (typeof part === "string") return part.trim() ? [part] : [];
      const block = asRecord(part);
      if (!block) return [];
      if (
        (block.type === "text" || block.type === "input_text" || block.type === "output_text" || block.type === undefined)
        && typeof block.text === "string"
      ) {
        return block.text.trim() ? [block.text] : [];
      }
      return [];
    }).join("\n").trim();
  } catch {
    return contentTruncated ? "" : payload.trim();
  }
}

export function displayTextForHermesRow(row: {
  role: string;
  content: string | null;
  content_is_json: number;
  content_truncated: number;
  display_kind: string | null;
}): string {
  const raw = extractHermesContentText(row.content, row.content_is_json, row.content_truncated);
  if (!raw) return "";
  if (row.role === "user") {
    const { text, stripped } = stripHermesCompactionCarrier(raw);
    if (stripped) return text;
  }
  if (row.display_kind === "hidden") return "";
  return raw;
}

export function hermesModelOnlyClause(schema: HermesSchema): string {
  return schema.messages.has("display_metadata")
    ? "AND (m.display_metadata IS NULL OR instr(m.display_metadata, 'model_only') = 0 OR COALESCE(json_extract(CASE WHEN json_valid(m.display_metadata) THEN m.display_metadata ELSE '{}' END, '$.model_only'), 0) = 0)"
    : "";
}

export function hermesBodySelectColumns(schema: HermesSchema, options: { full: boolean; tools: boolean }): string {
  const has = (col: string) => schema.messages.has(col);
  const plainContent = options.full
    ? "m.content"
    : `CAST(substr(CAST(m.content AS BLOB), 1, ${PREVIEW_CONTENT_BYTES}) AS TEXT)`;
  return [
    "m.id",
    "m.session_id",
    "m.role",
    "m.timestamp",
    `CASE WHEN ${MULTIMODAL_ARRAY} THEN ${MULTIMODAL_STRIPPED} WHEN ${MULTIMODAL_BLOB} THEN ${MULTIMODAL_PARTS} ELSE ${plainContent} END AS content`,
    `${MULTIMODAL_ARRAY} AS content_is_json`,
    options.full
      ? "0 AS content_truncated"
      : `NOT (${MULTIMODAL_BLOB}) AND length(CAST(m.content AS BLOB)) > ${PREVIEW_CONTENT_BYTES} AS content_truncated`,
    options.tools && has("tool_calls") ? "m.tool_calls" : "NULL AS tool_calls",
    options.tools && has("tool_call_id") ? "m.tool_call_id" : "NULL AS tool_call_id",
    options.tools && has("tool_name") ? "m.tool_name" : "NULL AS tool_name",
    has("display_kind") ? "m.display_kind" : "NULL AS display_kind",
  ].join(", ");
}

export function readHermesMessageIdentities(
  db: DatabaseSync,
  schema: HermesSchema,
  segmentIds: readonly string[],
  textOnly: boolean,
): HermesMessageIdentity[] {
  const has = (col: string) => schema.messages.has(col);
  const roles = textOnly ? "('user', 'assistant')" : "('user', 'assistant', 'tool')";
  const stmt = db.prepare(
    `SELECT m.id, m.session_id, m.role, m.timestamp,
       ${has("active") ? "COALESCE(m.active, 1)" : "1"} AS active,
       ${has("compacted") ? "COALESCE(m.compacted, 0)" : "0"} AS compacted,
       ${has("display_order") ? "m.display_order" : "NULL"} AS display_order,
       ${has("message_uid") ? "m.message_uid" : "NULL"} AS message_uid,
       ${has("_compressed_summary") ? "COALESCE(m._compressed_summary, 0)" : "0"} AS compressed_summary,
       ${has("display_kind") ? "m.display_kind" : "NULL"} AS display_kind
     FROM messages m
     WHERE m.session_id = ? AND m.role IN ${roles} ${hermesModelOnlyClause(schema)}
     ORDER BY m.id ASC`,
  );
  const out: HermesMessageIdentity[] = [];
  for (const segId of segmentIds) {
    out.push(...(stmt.all(segId) as unknown as HermesMessageIdentity[]));
  }
  return out;
}

function shownCopy(current: HermesMessageIdentity | null, next: HermesMessageIdentity): HermesMessageIdentity {
  if (!current) return next;
  if (
    current.role === "tool"
    && next.role === "tool"
    && current.message_uid
    && current.message_uid === next.message_uid
    && (current.compacted === 1 || current.timestamp === next.timestamp)
    && (next.display_order ?? 0) > (current.display_order ?? 0)
  ) {
    return current;
  }
  return next.active >= current.active ? next : current;
}

/** Folds compaction-generation duplicates while keeping rewound copies hidden (matches Orca/Hermes display projection). */
export function foldHermesDisplayedIdentities(
  identities: readonly HermesMessageIdentity[],
  latestSegmentId: string,
): Array<{ row: HermesMessageIdentity; inLatestActive: boolean }> {
  const groups: Array<{ shown: HermesMessageIdentity | null; newestRemoved: boolean; inLatestActive: boolean }> = [];
  const groupOf = new Map<string, number>();
  for (const row of identities) {
    const removed = row.active === 0 && row.compacted === 0;
    const keys: string[] = [];
    if (row.display_order !== null) keys.push(`slot:${row.session_id}:${row.display_order}`);
    if (row.message_uid) keys.push(`uid:${row.message_uid}`);
    if (!keys.length) keys.push(`copy:${row.role}:${row.timestamp}`);
    let index: number | undefined;
    for (const key of keys) {
      const found = groupOf.get(key);
      if (found !== undefined) { index = found; break; }
    }
    if (index === undefined) {
      index = groups.length;
      groups.push({ shown: null, newestRemoved: false, inLatestActive: false });
    }
    for (const key of keys) groupOf.set(key, index);
    const group = groups[index]!;
    group.newestRemoved = removed;
    if (!removed) {
      group.shown = shownCopy(group.shown, row);
      if (row.session_id === latestSegmentId && row.active !== 0) group.inLatestActive = true;
    }
  }
  return groups.flatMap((group) =>
    group.shown && !group.newestRemoved ? [{ row: group.shown, inLatestActive: group.inLatestActive }] : [],
  );
}

export function* readHermesBatchedBodies(
  db: DatabaseSync,
  schema: HermesSchema,
  rows: readonly HermesMessageIdentity[],
  textOnly: boolean,
): Generator<HermesMessageBodyRow> {
  const cols = hermesBodySelectColumns(schema, { full: true, tools: !textOnly });
  for (let start = 0; start < rows.length; start += BODY_BATCH) {
    const batch = rows.slice(start, start + BODY_BATCH);
    const placeholders = batch.map(() => "?").join(",");
    const found = db.prepare(
      `SELECT ${cols} FROM messages m WHERE m.id IN (${placeholders})`,
    ).all(...batch.map((row) => row.id)) as unknown as HermesMessageBodyRow[];
    const byId = new Map(found.map((row) => [row.id, row]));
    for (const row of batch) {
      const body = byId.get(row.id);
      if (body) yield body;
    }
  }
}

export function parseHermesToolCalls(raw: string | null): Array<{ id: string; name: string; args: unknown }> {
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ id: string; name: string; args: unknown }> = [];
  for (const item of parsed) {
    const record = asRecord(item);
    if (!record) continue;
    const fn: JsonRow = asRecord(record.function) ?? record;
    const name = typeof fn.name === "string" && fn.name.trim() ? fn.name.trim() : "";
    if (!name) continue;
    const rawArgs = fn.arguments;
    const args = typeof rawArgs === "string" ? (parseJsonObject(rawArgs) ?? rawArgs) : rawArgs;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    out.push({ id, name, args });
  }
  return out;
}

export function buildHermesToolActivity(call: { name: string; args: unknown }, output?: string): AgentSessionTool {
  return buildToolActivity({ name: call.name, args: call.args, output });
}
