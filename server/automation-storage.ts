import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { OwnedFile } from "./atomic.ts";

type Row = Record<string, any>;
export const automationStatePath = (file: string): string => file.replace(/\.json$/, "") + "-events.json";

function savedEvents(file: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(automationStatePath(file), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1) throw new Error("Invalid event automation state");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function withAutomationState(file: string, main: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const events = savedEvents(file);
  if (!events) return main;
  const merged = { ...main };
  for (const key of fields) {
    if (!Array.isArray(events[key]) || (main[key] !== undefined && !Array.isArray(main[key]))) throw new Error("Invalid event automation rows");
    merged[key] = [...(main[key] as unknown[] ?? []), ...events[key] as unknown[]];
  }
  return merged;
}

export class AutomationFile {
  private readonly main: OwnedFile;
  private events: OwnedFile;
  private readonly kind: "routines" | "waits";
  private hadEvents = false;
  constructor(file: string, kind: "routines" | "waits") {
    this.main = new OwnedFile(file, { mode: 0o600 });
    this.events = new OwnedFile(automationStatePath(file), { mode: 0o600 });
    this.kind = kind;
    try {
      const saved = savedEvents(file);
      if (saved) { this.events.loaded(JSON.stringify(saved)); this.hadEvents = true; }
    } catch { this.hadEvents = true; }
  }
  loaded(text: string): void { this.main.loaded(text); }
  write(input: string | Record<string, unknown>, beforeMainRename?: (tmp: string) => void): void {
    const value = (typeof input === "string" ? JSON.parse(input) : { ...input }) as Record<string, any>;
    const hasEvents = this.kind === "waits" ? value.waits.some((wait: Row) => wait.condition.kind === "thread_settled" || wait.automationId)
      : value.routines.some((routine: Row) => routine.schedule.type === "event") || value.runs.some((run: Row) => run.event);
    if (!this.hadEvents && !hasEvents) { this.main.write(typeof input === "string" ? input : JSON.stringify(value), beforeMainRename); return; }
    const event: Record<string, any> = { version: 1 };
    if (this.kind === "waits") {
      event.waits = value.waits.filter((wait: Row) => wait.condition.kind === "thread_settled" || wait.automationId);
      value.waits = value.waits.filter((wait: Row) => wait.condition.kind !== "thread_settled" && !wait.automationId);
    } else {
      const routines = value.routines.filter((routine: Row) => routine.schedule.type === "event");
      const ids = new Set(routines.map((routine: Row) => routine.id));
      event.routines = routines;
      event.runs = value.runs.filter((run: Row) => run.event || ids.has(run.routineId));
      for (const run of event.runs) ids.add(run.id);
      value.routines = value.routines.filter((routine: Row) => !ids.has(routine.id));
      value.runs = value.runs.filter((run: Row) => !ids.has(run.id));
      for (const key of ["routineRequestReceipts", "webhookRunReceipts"]) {
        const rows = value[key] ?? [];
        const belongs = (row: Row) => row.code || ids.has(row.runId) || ids.has(row.resultId) || row.webhookId?.startsWith("automation:");
        event[key] = rows.filter(belongs); value[key] = rows.filter((row: Row) => !belongs(row));
      }
    }
    const saveEvents = () => {
      if (this.hadEvents || Object.values(event).some(rows => Array.isArray(rows) && rows.length)) {
        this.events.write(JSON.stringify(event)); this.hadEvents = true;
      }
    };
    if (!beforeMainRename) {
      this.main.write(JSON.stringify(value));
      saveEvents();
      return;
    }
    const path = this.events.path;
    let rollback: (() => void) | undefined;
    try {
      const changed = this.main.write(JSON.stringify(value), tmp => {
        beforeMainRename(tmp);
        let prior: string | undefined;
        try { prior = readFileSync(path, "utf8"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const staged = JSON.stringify(event);
        if (!this.events.write(staged)) return;
        this.hadEvents = true;
        rollback = () => {
          this.events = new OwnedFile(path, { mode: 0o600 });
          if (readFileSync(path, "utf8") !== staged) return;
          if (prior === undefined) {
            unlinkSync(path);
            this.hadEvents = false;
          } else this.events.write(prior);
        };
      });
      if (!changed) saveEvents();
    } catch (error) {
      rollback?.();
      throw error;
    }
  }
}

export function readAutomationMain(file: string, kind: "routines" | "waits"): string {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !existsSync(automationStatePath(file))) throw error;
    return JSON.stringify(kind === "waits" ? { version: 1, waits: [] } : { version: 1, routines: [], runs: [] });
  }
}
