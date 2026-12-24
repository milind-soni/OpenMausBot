// registry.db: the threads of bots.json and groups.json as rows (docs/design/threads-in-sqlite.md). Until a folder is
// flipped (stage d, not built) the rows are a checked copy of the JSON, which holds every thread: a damaged database is
// harmless, and the server makes it again from the JSON at its next start (registry-rows.ts). The fix removes it now,
// after copying it into the doctor's backup, ONLY when mayDiscardRows confirms the JSON holds every thread. On a flipped
// folder the database is the only copy of its threads, and this fix refuses.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { REGISTRY_DB, REGISTRY_DB_VERSION, removeRegistryDb } from "../../registry-db.ts";
import { mayDiscardRows } from "../../registry-state.ts";
import type { DoctorCheck } from "../types.ts";

type Verdict = { kind: "ok"; version: number } | { kind: "damaged"; text: string } | { kind: "unchecked"; reason: string };

function look(file: string): Verdict {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    const lines = (db.prepare("PRAGMA quick_check(20)").all() as Record<string, unknown>[]).map((row) => String(Object.values(row)[0]));
    if (!(lines.length === 1 && lines[0] === "ok")) return { kind: "damaged", text: `${lines.length} problem${lines.length === 1 ? "" : "s"} (first: ${lines[0]?.slice(0, 160) ?? "unknown"})` };
    return { kind: "ok", version: Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) };
  } catch (error) {
    const code = (error as { errcode?: unknown }).errcode;
    const text = error instanceof Error ? error.message.slice(0, 160) : String(error);
    return typeof code === "number" && [11, 26].includes(code & 0xff) ? { kind: "damaged", text } : { kind: "unchecked", reason: text };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function registryDbCheck(): DoctorCheck {
  return {
    id: "registry-db",
    title: "Thread rows",
    looksAt: `${REGISTRY_DB}, ${REGISTRY_DB}-wal`,
    check(ctx) {
      const file = join(ctx.dataDir, REGISTRY_DB);
      if (!existsSync(file)) return { status: "ok", summary: "Not there (made after the server starts, beside bots.json and groups.json)." };
      // As the server starts, the file is not read: SQLite's check reads all of it before the server listens, and the
      // server opens it after listening and makes a damaged one again itself (registry-rows.ts).
      if (ctx.mode === "start") return { status: "ok", summary: "Left to the server, which checks it as it opens it after starting; openmausbot doctor --data reads it whole." };
      const verdict = ctx.earlier ? (ctx.earlier.detail as { verdict?: Verdict } | undefined)?.verdict ?? look(file) : look(file);
      if (verdict.kind === "damaged") {
        const disposable = mayDiscardRows(ctx.dataDir);
        if (!disposable) {
          return {
            status: "problem",
            fixable: false,
            detail: { file, verdict },
            summary: `SQLite finds the thread rows damaged: ${verdict.text}. The folder may be flipped or the JSON lacks inline threads, so the doctor leaves registry.db alone.`,
          };
        }
        return { status: "problem", fixable: true, detail: { file, verdict },
          summary: `SQLite finds the thread rows damaged: ${verdict.text}. bots.json and groups.json hold every thread; the server makes the rows again.` };
      }
      if (verdict.kind === "unchecked") return { status: "ok", summary: `Not checked (${verdict.reason}); the server checks it itself as it starts.`, detail: { verdict } };
      if (verdict.version > REGISTRY_DB_VERSION) return { status: "ok", summary: `Written by a later release (schema ${verdict.version}); this release leaves it alone and keeps rows off.`, detail: { verdict } };
      return { status: "ok", summary: "SQLite finds it sound (a copy of the threads in bots.json and groups.json).", detail: { verdict } };
    },
    fix(ctx, finding, backup) {
      if (!mayDiscardRows(ctx.dataDir)) {
        return "Left registry.db alone: the folder may be flipped or the JSON does not hold a complete inline copy of its threads.";
      }
      const { file } = finding.detail as { file: string };
      for (const path of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(path)) backup.copy("registry-db", path);
      removeRegistryDb(ctx.dataDir);
      return "Removed the damaged thread rows; the server makes them again from bots.json and groups.json.";
    },
  };
}
