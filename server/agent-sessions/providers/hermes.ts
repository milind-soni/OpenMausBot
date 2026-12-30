// Hermes Agent session provider facade; SQLite store/lineage logic lives in `hermes/store.ts`
// and display projection / multimodal message decoding lives in `hermes/messages.ts`.
import { basename, dirname, resolve } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { LruCache, oneLine, openReadOnlySqlite, safeRealpath } from "../io.ts";
import type {
  AgentSessionProvider,
  AgentSessionSource,
  DiscoveredSession,
  NativeResumePreparation,
  SourceResolveContext,
} from "../provider.ts";
import { applyTranscriptBudget } from "../transcript-budget.ts";
import {
  AGENT_SESSION_MAX_BYTES,
  type AgentSessionMessage,
  type AgentSessionRead,
  type AgentSessionSummaryDraft,
  type AgentSessionTranscript,
} from "../types.ts";
import {
  buildHermesToolActivity,
  displayTextForHermesRow,
  extractHermesContentText,
  foldHermesDisplayedIdentities,
  hermesBodySelectColumns,
  hermesModelOnlyClause,
  parseHermesToolCalls,
  readHermesBatchedBodies,
  readHermesMessageIdentities,
  stripHermesCompactionCarrier,
  type HermesMessageBodyRow,
  type HermesMessageIdentity,
} from "./hermes/messages.ts";
import {
  discoverHermesSessionEntries,
  hermesDataHome,
  hermesEpochMs,
  isValidHermesSessionId,
  readHermesSchema,
  type HermesSessionLocator,
} from "./hermes/store.ts";

export { discoverHermesSessionEntries, hermesDataHome, hermesProfileRoot, type HermesSessionLocator } from "./hermes/store.ts";
export { stripHermesCompactionCarrier } from "./hermes/messages.ts";

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const HERMES_SEARCH_MAX_BYTES = 16 * 1024 * 1024;
const PREVIEW_TURNS = 12;

const summaryCache = new LruCache<string, { sidecarStamp: string; summary: AgentSessionSummaryDraft | null }>(4096);

function readHermesSummarySync(
  home: string,
  entry: DiscoveredSession<HermesSessionLocator>,
): AgentSessionSummaryDraft | null {
  const { dbPath, segmentIds, rawTitle, cwd, model, createdAt } = entry.locator;
  const cacheKey = `${dbPath}\0${entry.id}`;
  const cached = summaryCache.get(cacheKey);
  if (cached && cached.sidecarStamp === entry.sidecarStamp) return cached.summary;

  const db = openReadOnlySqlite(dbPath);
  if (!db) return null;
  try {
    const schema = readHermesSchema(db, dbPath);
    if (!schema || !segmentIds.length) return null;
    const cols = hermesBodySelectColumns(schema, { full: false, tools: false });
    const activeClause = schema.messages.has("active") ? "AND COALESCE(m.active, 1) != 0" : "";
    const summaryExclude = schema.messages.has("_compressed_summary") ? "AND COALESCE(m._compressed_summary, 0) = 0" : "";
    const modelFilter = hermesModelOnlyClause(schema);

    let firstUser = "";
    if (!rawTitle) {
      const headStmt = db.prepare(
        `SELECT ${cols} FROM messages m WHERE m.session_id = ? AND m.role = 'user' ${modelFilter} ORDER BY m.id ASC LIMIT 5`,
      );
      for (const segId of segmentIds) {
        for (const row of headStmt.all(segId) as unknown as HermesMessageBodyRow[]) {
          const text = displayTextForHermesRow(row);
          if (text) { firstUser = text; break; }
        }
        if (firstUser) break;
      }
    }

    let last: { role: "user" | "bot"; text: string } | undefined;
    const tailStmt = db.prepare(
      `SELECT ${cols} FROM messages m WHERE m.session_id = ? AND m.role IN ('user', 'assistant') ${activeClause} ${summaryExclude} ${modelFilter} ORDER BY m.id DESC LIMIT ${PREVIEW_TURNS}`,
    );
    for (let i = segmentIds.length - 1; i >= 0; i -= 1) {
      for (const row of tailStmt.all(segmentIds[i]!) as unknown as HermesMessageBodyRow[]) {
        const text = displayTextForHermesRow(row);
        if (text) { last = { role: row.role === "user" ? "user" : "bot", text }; break; }
      }
      if (last) break;
    }

    if (!last && !firstUser) {
      summaryCache.set(cacheKey, { sidecarStamp: entry.sidecarStamp, summary: null });
      return null;
    }

    const chosenTitle = rawTitle || firstUser || (cwd ? basename(cwd) : "") || "Hermes session";
    const summary: AgentSessionSummaryDraft = {
      id: entry.id,
      title: oneLine(redactSecretsInText(chosenTitle), TITLE_CHARS),
      preview: last ? oneLine(redactSecretsInText(last.text), PREVIEW_CHARS) : "",
      previewRole: last?.role ?? null,
      model,
      cwd,
      folderName: (cwd ? basename(cwd) : "") || basename(home) || "Hermes session",
      projectKey: cwd ?? `hermes:${home}`,
      updatedAt: entry.updatedAt,
      createdAt,
    };
    summaryCache.set(cacheKey, { sidecarStamp: entry.sidecarStamp, summary });
    return summary;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch {}
  }
}

export function readHermesTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<HermesSessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isValidHermesSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not a Hermes session ID." };
  const id = sessionId.trim();
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This Hermes session is already open in another conversation." };
  const found = options.entry ?? discoverHermesSessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No Hermes session with that ID was found on this computer." };
  if (!found.locator.cwd) return { ok: false, reason: "no-cwd", error: "This Hermes session records no working folder, so it can't be continued here." };

  const db = openReadOnlySqlite(found.locator.dbPath);
  if (!db) return { ok: false, reason: "unreadable", error: "This Hermes session's database could not be read." };
  const textOnly = options.textOnly === true;

  let messages: AgentSessionMessage[];
  let firstUserText = "";
  try {
    const schema = readHermesSchema(db, found.locator.dbPath);
    if (!schema) return { ok: false, reason: "unreadable", error: "This Hermes session's database schema is unreadable." };
    const identities = readHermesMessageIdentities(db, schema, found.locator.segmentIds, textOnly);
    const latestSegmentId = found.locator.segmentIds.at(-1)!;
    const hasCompaction =
      found.locator.segmentIds.length > 1
      || identities.some((row) => row.compacted === 1 || row.compressed_summary === 1);
    const folded = foldHermesDisplayedIdentities(identities, latestSegmentId);

    let chosenIdentities: HermesMessageIdentity[];
    let compactionAt: number | null = null;
    if (hasCompaction) {
      const activeInLatest = folded.filter((entry) => entry.inLatestActive).map((entry) => entry.row);
      const summaryRow = activeInLatest.find((row) => row.compressed_summary === 1)
        ?? identities.findLast((row) => row.compressed_summary === 1);
      const liveWithoutPureSummary = activeInLatest.filter((row) => row.compressed_summary !== 1);
      if (liveWithoutPureSummary.some((row) => row.role === "user" || row.role === "assistant")) {
        chosenIdentities = activeInLatest;
        compactionAt = hermesEpochMs(summaryRow?.timestamp) ?? hermesEpochMs(liveWithoutPureSummary[0]?.timestamp) ?? found.updatedAt;
      } else {
        chosenIdentities = folded.map((entry) => entry.row);
      }
    } else {
      chosenIdentities = folded.map((entry) => entry.row);
    }

    const bodyRows: HermesMessageBodyRow[] = [];
    let rawBytes = 0;
    for (const body of readHermesBatchedBodies(db, schema, chosenIdentities, textOnly)) {
      rawBytes += (body.content?.length ?? 0) + (body.tool_calls?.length ?? 0);
      if (rawBytes > AGENT_SESSION_MAX_BYTES) {
        return { ok: false, reason: "oversized", error: "This Hermes session's transcript is too large to import." };
      }
      bodyRows.push(body);
    }

    const identityById = new Map(chosenIdentities.map((row) => [row.id, row]));
    const toolOutputs = new Map<string, string>();
    if (!textOnly) {
      for (const body of bodyRows) {
        if (body.role !== "tool") continue;
        const callId = body.tool_call_id?.trim();
        if (!callId) continue;
        const out = extractHermesContentText(body.content, body.content_is_json, body.content_truncated);
        if (out) toolOutputs.set(callId, out);
      }
    }

    messages = [];
    if (compactionAt !== null) {
      messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at: compactionAt });
    }
    for (const body of bodyRows) {
      const at = hermesEpochMs(body.timestamp) ?? found.updatedAt;
      const ident = identityById.get(body.id);
      if (body.role === "tool") continue;

      if (ident?.compressed_summary === 1) {
        if (body.role === "user") {
          const raw = extractHermesContentText(body.content, body.content_is_json, body.content_truncated);
          const stripped = stripHermesCompactionCarrier(raw);
          if (stripped.stripped && stripped.text) {
            const redacted = redactSecretsInText(stripped.text);
            if (!firstUserText) firstUserText = redacted;
            messages.push({ role: "user", kind: "text", text: redacted, at });
          }
        }
        continue;
      }

      if (body.role === "user") {
        const text = displayTextForHermesRow(body);
        if (text) {
          const redacted = redactSecretsInText(text);
          if (!firstUserText) firstUserText = redacted;
          messages.push({ role: "user", kind: "text", text: redacted, at });
        }
        continue;
      }

      if (body.role === "assistant") {
        const text = displayTextForHermesRow(body);
        if (text) messages.push({ role: "bot", kind: "text", text: redactSecretsInText(text), at });
        if (!textOnly && body.tool_calls) {
          for (const call of parseHermesToolCalls(body.tool_calls)) {
            messages.push({
              role: "bot",
              kind: "activity",
              tool: buildHermesToolActivity(call, call.id ? toolOutputs.get(call.id) : undefined),
              at,
            });
          }
        }
      }
    }
  } catch {
    return { ok: false, reason: "unreadable", error: "This Hermes session's transcript could not be read." };
  } finally {
    try { db.close(); } catch {}
  }

  const budgeted = applyTranscriptBudget(messages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This Hermes session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This Hermes session's transcript is too large to import." };

  const title = oneLine(
    redactSecretsInText(found.locator.rawTitle || firstUserText || basename(found.locator.cwd) || "Hermes session"),
    TITLE_CHARS,
  );
  return {
    ok: true,
    session: {
      agent: "hermes",
      id,
      title,
      cwd: found.locator.cwd,
      model: found.locator.model,
      createdAt: found.locator.createdAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

export const HermesSessionProvider: AgentSessionProvider<HermesSessionLocator> = {
  id: "hermes",
  displayName: "Hermes",
  nativeDriverKinds: ["hermesAgent"],
  maxSearchIndexBytes: HERMES_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => isValidHermesSessionId(id),
  normalizeSessionId: (id) => id.trim(),
  defaultHome: (env) => hermesDataHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const config = ctx.entry.config as { profileHome?: unknown } | undefined;
    const configuredProfile = ctx.isNative && typeof config?.profileHome === "string" && config.profileHome.trim()
      ? resolve(config.profileHome.trim())
      : null;
    const effectiveEnv = ctx.isNative ? { ...ctx.env, ...ctx.entry.environment } : ctx.env;
    const home = configuredProfile ?? hermesDataHome(effectiveEnv);
    return {
      agent: "hermes",
      home,
      ...(ctx.isNative ? { instanceId: ctx.instanceId } : {}),
      native: ctx.isNative,
      ...(ctx.isNative ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverHermesSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    return readHermesSummarySync(home, entry);
  },

  async readTranscript(home, id, options) {
    return readHermesTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `hermes:${home}`;
  },

  async prepareNativeResume(
    source: AgentSessionSource,
    transcript: AgentSessionTranscript,
  ): Promise<NativeResumePreparation> {
    const found = discoverHermesSessionEntries(source.home).find((candidate) => candidate.id === transcript.id);
    if (!found) {
      return {
        ok: false,
        warning: `hermes: imported session ${transcript.id} will continue from its transcript: session not found in state.db`,
      };
    }
    if (safeRealpath(dirname(found.locator.dbPath)) !== safeRealpath(source.home)) {
      return {
        ok: false,
        warning: `hermes: imported session ${transcript.id} belongs to another Hermes profile; continuing from transcript replay`,
      };
    }
    return { ok: true, resumeCursor: found.locator.rawId };
  },
};
