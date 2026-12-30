// Pre-1.2 OpenCode legacy JSON storage reader (`<dataDir>/storage/{session,message,part}`).
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { redactSecretsInText } from "../../../../shared/redact.ts";
import {
  asRecord,
  isSafeSessionId,
  oneLine,
  parseJsonObject,
  parseTimestampMs,
  regularDirExists,
  stringField,
  type JsonRow,
} from "../../io.ts";
import type { DiscoveredSession } from "../../provider.ts";
import {
  AGENT_SESSION_MAX_BYTES,
  type AgentSessionMessage,
  type AgentSessionSummaryDraft,
} from "../../types.ts";
import {
  formatOpenCodeModel,
  isOpenCodeDefaultTitle,
  OPENCODE_PREVIEW_MAX_ROW_BYTES,
  openCodeToolFromBlock,
} from "./shared.ts";

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;

export interface LegacyOpenCodeJsonLocator {
  kind: "json";
  storageDir: string;
  sessionFile: string;
  rawTitle: string;
  cwd: string | null;
  createdAt: number;
  updatedAt: number;
}

export function legacyOpenCodeStorageStamp(storageDir: string): string {
  const sessionRoot = join(storageDir, "session");
  if (!regularDirExists(sessionRoot)) return "";
  try {
    const rootStat = lstatSync(sessionRoot);
    const parts = [`r:${Math.trunc(rootStat.mtimeMs)}`];
    for (const proj of readdirSync(sessionRoot, { withFileTypes: true })) {
      if (proj.isSymbolicLink() || !proj.isDirectory()) continue;
      try {
        parts.push(`${proj.name}:${Math.trunc(lstatSync(join(sessionRoot, proj.name)).mtimeMs)}`);
      } catch {}
    }
    return parts.join("|");
  } catch {
    return "";
  }
}

export function discoverLegacyOpenCodeJsonSessions(
  storageDir: string,
  skipIds: ReadonlySet<string>,
): DiscoveredSession<LegacyOpenCodeJsonLocator>[] {
  const sessionRoot = join(storageDir, "session");
  if (!regularDirExists(sessionRoot)) return [];
  const entries: DiscoveredSession<LegacyOpenCodeJsonLocator>[] = [];
  let projects;
  try { projects = readdirSync(sessionRoot, { withFileTypes: true }); } catch { return []; }
  for (const proj of projects) {
    if (proj.isSymbolicLink() || !proj.isDirectory()) continue;
    const projDir = join(sessionRoot, proj.name);
    let files;
    try { files = readdirSync(projDir, { withFileTypes: true }); } catch { continue; }
    for (const file of files) {
      if (file.isSymbolicLink() || !file.isFile() || !file.name.endsWith(".json")) continue;
      const full = join(projDir, file.name);
      let stats;
      try { stats = lstatSync(full); } catch { continue; }
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0 || stats.size > 512 * 1024) continue;
      let parsed: JsonRow | undefined;
      try { parsed = parseJsonObject(readFileSync(full, "utf8")); } catch { continue; }
      if (!parsed) continue;
      const id = stringField(parsed, "id");
      if (!isSafeSessionId(id) || skipIds.has(id) || stringField(parsed, "parentID", "parent_id")) continue;

      const msgDir = join(storageDir, "message", id);
      let msgBytes = 0;
      let msgCount = 0;
      let latestMtime = stats.mtimeMs;
      try {
        for (const msgEntry of readdirSync(msgDir, { withFileTypes: true })) {
          if (msgEntry.isSymbolicLink() || !msgEntry.isFile() || !msgEntry.name.endsWith(".json")) continue;
          try {
            const mStat = lstatSync(join(msgDir, msgEntry.name));
            if (!mStat.isFile() || mStat.isSymbolicLink()) continue;
            msgCount += 1;
            msgBytes += mStat.size;
            if (mStat.mtimeMs > latestMtime) latestMtime = mStat.mtimeMs;
          } catch {}
        }
      } catch {
        continue;
      }
      if (msgCount <= 0) continue;

      const time = asRecord(parsed.time);
      const createdAt = parseTimestampMs(time?.created) ?? stats.mtimeMs;
      const updatedAt = Math.max(createdAt, parseTimestampMs(time?.updated) ?? 0, latestMtime);
      const cwd = stringField(parsed, "directory") || null;
      const rawTitle = stringField(parsed, "title");
      entries.push({
        id,
        updatedAt,
        size: Math.max(1, msgBytes),
        sidecarStamp: JSON.stringify(["json", rawTitle, cwd ?? "", msgCount, msgBytes, Math.trunc(latestMtime)]),
        locator: { kind: "json", storageDir, sessionFile: full, rawTitle, cwd, createdAt, updatedAt },
      });
    }
  }
  return entries;
}

function readJsonDirObjects(dir: string): JsonRow[] {
  let files;
  try { files = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const names = files
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
  const out: JsonRow[] = [];
  for (const name of names) {
    const full = join(dir, name);
    try {
      const stats = lstatSync(full);
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size > OPENCODE_PREVIEW_MAX_ROW_BYTES) continue;
      const parsed = parseJsonObject(readFileSync(full, "utf8"));
      if (parsed) out.push(parsed);
    } catch {}
  }
  return out;
}

export function readLegacyOpenCodeJsonSummarySync(
  home: string,
  entry: DiscoveredSession<LegacyOpenCodeJsonLocator>,
): AgentSessionSummaryDraft | null {
  const { storageDir, rawTitle, cwd, createdAt } = entry.locator;
  const msgs = readJsonDirObjects(join(storageDir, "message", entry.id));
  if (!msgs.length) return null;
  msgs.sort((a, b) => {
    const aAt = parseTimestampMs(asRecord(a.time)?.created) ?? 0;
    const bAt = parseTimestampMs(asRecord(b.time)?.created) ?? 0;
    return aAt !== bAt ? aAt - bAt : stringField(a, "id").localeCompare(stringField(b, "id"));
  });

  const firstTextOf = (msgId: string): string => {
    for (const part of readJsonDirObjects(join(storageDir, "part", msgId))) {
      if (part.type === "text" && part.synthetic !== true && part.ignored !== true && typeof part.text === "string" && part.text.trim()) {
        return part.text.trim();
      }
    }
    return "";
  };

  let firstUser = "";
  if (!rawTitle || isOpenCodeDefaultTitle(rawTitle)) {
    for (const msg of msgs) {
      if (msg.role !== "user") continue;
      const msgId = stringField(msg, "id");
      if (!msgId) continue;
      const text = firstTextOf(msgId);
      if (text) { firstUser = text; break; }
    }
  }

  let last: { role: "user" | "bot"; text: string } | undefined;
  let latestModel: string | null = null;
  let resolvedCwd = cwd;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i]!;
    if (!latestModel) latestModel = formatOpenCodeModel(msg.model ?? msg);
    if (!resolvedCwd) resolvedCwd = stringField(asRecord(msg.path), "cwd") || null;
    if (!last) {
      const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "bot" : null;
      const msgId = stringField(msg, "id");
      if (role && msgId) {
        const parts = readJsonDirObjects(join(storageDir, "part", msgId));
        for (let j = parts.length - 1; j >= 0; j -= 1) {
          const part = parts[j]!;
          if (part.type === "text" && part.synthetic !== true && part.ignored !== true && typeof part.text === "string" && part.text.trim()) {
            last = { role, text: part.text.trim() };
            break;
          }
        }
      }
    }
    if (last && latestModel && resolvedCwd) break;
  }

  if (!last && !firstUser) return null;
  const namedTitle = rawTitle && !isOpenCodeDefaultTitle(rawTitle) ? rawTitle : "";
  const chosenTitle = namedTitle || firstUser || rawTitle || (resolvedCwd ? basename(resolvedCwd) : "") || "OpenCode session";
  return {
    id: entry.id,
    title: oneLine(redactSecretsInText(chosenTitle), TITLE_CHARS),
    preview: last ? oneLine(redactSecretsInText(last.text), PREVIEW_CHARS) : "",
    previewRole: last?.role ?? null,
    model: latestModel,
    cwd: resolvedCwd,
    folderName: (resolvedCwd ? basename(resolvedCwd) : "") || basename(home) || "OpenCode session",
    projectKey: resolvedCwd ?? `opencode:${home}`,
    updatedAt: entry.updatedAt,
    createdAt,
  };
}

export function readLegacyOpenCodeJsonTranscript(
  locator: LegacyOpenCodeJsonLocator,
  sessionId: string,
  fallbackAt: number,
  textOnly: boolean,
): { messages: AgentSessionMessage[]; model: string | null; cwd: string | null; firstUserText: string; oversized: boolean } {
  const msgDir = join(locator.storageDir, "message", sessionId);
  let files;
  try { files = readdirSync(msgDir, { withFileTypes: true }); } catch {
    return { messages: [], model: null, cwd: locator.cwd, firstUserText: "", oversized: false };
  }
  let rawBytes = 0;
  const msgs: JsonRow[] = [];
  for (const entry of files) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
    const full = join(msgDir, entry.name);
    let raw: string;
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      rawBytes += st.size;
      if (rawBytes > AGENT_SESSION_MAX_BYTES) return { messages: [], model: null, cwd: locator.cwd, firstUserText: "", oversized: true };
      raw = readFileSync(full, "utf8");
    } catch { continue; }
    const parsed = parseJsonObject(raw);
    if (parsed) msgs.push(parsed);
  }
  msgs.sort((a, b) => {
    const aAt = parseTimestampMs(asRecord(a.time)?.created) ?? 0;
    const bAt = parseTimestampMs(asRecord(b.time)?.created) ?? 0;
    return aAt !== bAt ? aAt - bAt : stringField(a, "id").localeCompare(stringField(b, "id"));
  });

  const messages: AgentSessionMessage[] = [];
  let model: string | null = null;
  let cwd = locator.cwd;
  let firstUserText = "";

  for (const msg of msgs) {
    const at = parseTimestampMs(asRecord(msg.time)?.created) ?? fallbackAt;
    const rowModel = formatOpenCodeModel(msg.model ?? msg);
    if (rowModel) model = rowModel;
    if (!cwd) cwd = stringField(asRecord(msg.path), "cwd") || null;
    const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "bot" : null;
    if (!role) continue;
    if (role === "bot" && msg.summary === true) {
      messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
      continue;
    }
    const msgId = stringField(msg, "id");
    if (!msgId) continue;
    const partDir = join(locator.storageDir, "part", msgId);
    let partFiles;
    try { partFiles = readdirSync(partDir, { withFileTypes: true }); } catch { continue; }
    const sortedNames = partFiles
      .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();

    let textBuf: string[] = [];
    const flush = () => {
      if (!textBuf.length) return;
      const joined = redactSecretsInText(textBuf.join("\n").trim());
      textBuf = [];
      if (joined) {
        if (role === "user" && !firstUserText) firstUserText = joined;
        messages.push({ role, kind: "text", text: joined, at });
      }
    };
    for (const name of sortedNames) {
      const full = join(partDir, name);
      let raw: string;
      try {
        const st = lstatSync(full);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        rawBytes += st.size;
        if (rawBytes > AGENT_SESSION_MAX_BYTES) return { messages: [], model, cwd, firstUserText, oversized: true };
        raw = readFileSync(full, "utf8");
      } catch { continue; }
      if (textOnly && !raw.includes('"text"') && !raw.includes('"compaction"')) continue;
      const part = parseJsonObject(raw);
      if (!part || part.synthetic === true || part.ignored === true) continue;
      if (part.type === "compaction") {
        flush();
        messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
      } else if (part.type === "text" && typeof part.text === "string") {
        textBuf.push(part.text);
      } else if (!textOnly && part.type === "tool" && role === "bot") {
        flush();
        messages.push({ role: "bot", kind: "activity", tool: openCodeToolFromBlock(part), at });
      }
    }
    flush();
  }
  return { messages, model, cwd, firstUserText, oversized: false };
}
