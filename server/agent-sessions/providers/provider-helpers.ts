// Cohesive helpers shared only across session providers (tool formatting, content extraction, JSONL header probing).
import { closeSync, openSync, readSync } from "node:fs";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { commandSummary, toolDetailPreview } from "../../tool-summary.ts";
import {
  asRecord,
  isSafeSessionId,
  LruCache,
  normalizeFlexSessionId,
  parseJsonObject,
  type JsonRow,
} from "../io.ts";
import type { AgentSessionTool } from "../types.ts";

const HEADER_PROBE_BYTES = 4096;

/** Extracts plain text from a string or standard content-block array (`text`, `input_text`, `output_text`). */
export function extractStandardContentText(
  content: unknown,
  options: { skipSynthetic?: boolean } = {},
): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const skipSynthetic = options.skipSynthetic === true;
  return content.flatMap((part) => {
    if (typeof part === "string") return part.trim() ? [part] : [];
    const block = asRecord(part);
    if (!block) return [];
    if (skipSynthetic && (block.synthetic === true || block.ignored === true)) return [];
    if (
      (block.type === "text" || block.type === "input_text" || block.type === "output_text")
      && typeof block.text === "string"
    ) {
      return [block.text];
    }
    return [];
  }).join("\n").trim();
}

/** Builds a redacted, preview-bounded tool activity payload shared by all session providers. */
export function buildToolActivity(params: {
  name: string;
  args?: unknown;
  fallbackSummary?: string;
  output?: string;
  ok?: boolean;
}): AgentSessionTool {
  const name = params.name.trim() || "tool";
  const input = params.args === undefined ? undefined : toolDetailPreview(params.args);
  const summaryRaw = commandSummary(params.args) ?? (params.fallbackSummary?.trim() || undefined);
  const output = params.output ? toolDetailPreview(params.output) : undefined;
  return {
    name,
    ...(input === undefined ? {} : { input }),
    ...(summaryRaw ? { summary: redactSecretsInText(summaryRaw).slice(0, 200) } : {}),
    ...(output === undefined ? {} : { output }),
    ...(params.ok === undefined ? {} : { ok: params.ok }),
  };
}

/** Probes only the first 4 KB of a JSONL file for `{ type: "session", id }`, cached by `(mtimeMs, size)`. */
export function probeJsonlHeaderSessionId(
  file: string,
  mtimeMs: number,
  size: number,
  cache: LruCache<string, { mtimeMs: number; size: number; id: string | null }>,
): string | null {
  const cached = cache.get(file);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.id;
  let id: string | null = null;
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const len = Math.min(size, HEADER_PROBE_BYTES);
    const buf = Buffer.alloc(len);
    const read = readSync(fd, buf, 0, len, 0);
    const firstLine = buf.subarray(0, read).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
    const row: JsonRow | undefined = parseJsonObject(firstLine);
    if (row?.type === "session" && typeof row.id === "string" && isSafeSessionId(row.id)) {
      id = normalizeFlexSessionId(row.id);
    }
  } catch {
    id = null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch {}
  }
  cache.set(file, { mtimeMs, size, id });
  return id;
}
