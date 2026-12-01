// One-way delivery of a bot's committed notes to an external memory service, configured in config.json
// `memoryConnectors`. File-only like mcpServers, and opt-in per bot: `bots` maps a bot id to its bank.
//
// A delivery is fire and forget: it never slows down or fails the memory write it reports, sends only the lines a bot or
// the person added (already redacted by the journal), and never reads anything back. `hindsight` retains through
// `/v1/default/banks/<bank>/memories`; `webhook` posts `{ bank, content, metadata }` to the url as it is.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { DATA_DIR, type AppConfig } from "./config.ts";

export interface MemoryConnectorTarget {
  kind: "hindsight" | "webhook";
  url: string;
  token?: string;
  bank: string;
}

/** The note a connector receives: the redacted lines this change added, and where they went. */
export interface MemoryConnectorNote {
  id: string;
  botId: string;
  path: string;
  at: number;
  content: string;
}

const TIMEOUT_MS = 10_000;
const MAX_CONTENT_CHARS = 100_000;

function loopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** A token goes only over https or to this machine, as the journal's own rules expect of secrets. */
function tokenAllowed(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && loopback(url.hostname));
}

/** The connectors a bot opted in to. A malformed row is skipped: one bad entry never stops the others. */
export function memoryConnectorTargets(raw: unknown, botId: string): MemoryConnectorTarget[] {
  if (!Array.isArray(raw)) return [];
  const targets: MemoryConnectorTarget[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const kind = row.kind === "hindsight" || row.kind === "webhook" ? row.kind : null;
    const bots = row.bots && typeof row.bots === "object" && !Array.isArray(row.bots) ? row.bots as Record<string, unknown> : null;
    const bank = bots?.[botId];
    if (!kind || typeof row.url !== "string" || typeof bank !== "string" || !bank.trim()) continue;
    let url: URL;
    try { url = new URL(row.url.trim()); } catch { continue; }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    const token = typeof row.token === "string" && row.token ? row.token : undefined;
    if (token && !tokenAllowed(url)) continue;
    const bankName = bank.trim();
    if (kind === "hindsight") {
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/default/banks/${encodeURIComponent(bankName)}/memories`;
    }
    targets.push({ kind, url: url.href, ...(token ? { token } : {}), bank: bankName });
  }
  return targets;
}

/** What a journal entry leaves for a connector: its added lines, redacted where the entry was. */
export function noteFromEntry(entry: { id: string; botId: string; path: string; at: number; diff: string }): MemoryConnectorNote {
  const lines = entry.diff.split("\n");
  // The file header is skipped by position: once it is past, a "+" line is content even when it starts with "++".
  const header = (index: number, marker: string) => lines[index]?.startsWith(marker) === true;
  const start = header(0, "--- ") ? (header(1, "+++ ") ? 2 : 1) : 0;
  const added = lines.slice(start).filter((line) => line.startsWith("+")).map((line) => line.slice(1));
  const content = added.join("\n").slice(0, MAX_CONTENT_CHARS);
  return { id: entry.id, botId: entry.botId, path: entry.path, at: entry.at, content };
}

/** Posts one note. Resolves to whether the service took it; never rejects. */
export async function deliverMemoryNote(target: MemoryConnectorTarget, note: MemoryConnectorNote, request: typeof fetch = fetch): Promise<boolean> {
  if (!note.content) return false;
  const metadata = { botId: note.botId, path: note.path, id: note.id, at: note.at };
  const body = target.kind === "hindsight"
    ? { items: [{ content: note.content, metadata: { ...metadata, at: String(note.at) } }] }
    : { bank: target.bank, content: note.content, metadata };
  try {
    const response = await request(target.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(target.token ? { authorization: `Bearer ${target.token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

type ConnectorConfig = Pick<AppConfig, "memoryConnectors">;
let cached: { mtimeMs: number; size: number; raw: unknown[] } | undefined;

/** config.json's connectors, re-read only when the file changed; [] when it cannot be read. */
function connectorsOnDisk(file = join(DATA_DIR, "config.json")): unknown[] {
  try {
    const stat = statSync(file);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ConnectorConfig>;
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, raw: Array.isArray(parsed.memoryConnectors) ? parsed.memoryConnectors : [] };
    }
    return cached.raw;
  } catch {
    return [];
  }
}

/** Test seam: forget the config cache. */
export function forgetMemoryConnectors(): void { cached = undefined; }

/** Sends one committed change to every connector its bot opted in to; a no-op when there are none. */
export function notifyMemoryChange(entry: { id: string; botId: string; path: string; at: number; diff: string; actor: string; kind: string }): void {
  if (entry.kind === "deleted" || (entry.actor !== "bot" && entry.actor !== "person")) return;
  const targets = memoryConnectorTargets(connectorsOnDisk(), entry.botId);
  if (!targets.length) return;
  const note = noteFromEntry(entry);
  for (const target of targets) void deliverMemoryNote(target, note).catch(() => {});
}
