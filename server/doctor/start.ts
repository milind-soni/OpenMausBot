// The doctor as a server starts: on the first start of a version (the version that last started is kept in
// doctor-state.json), after the folder's lease is this server's and before anything loads the registries or the
// messages. It applies the safe fixes, logs a line for each finding, and keeps a short summary for /api/health. It
// never stops the server: the one thing that would make starting damage data, a newer data format, has already
// stopped it (data-format.ts), and anything that throws here is logged and passed over. SQLite's check of messages.db reads
// the whole file, so a server runs it on its own thread once it listens; the version is recorded after that.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { messagesDbCheck, type MessagesDbLater, type Verdict } from "./checks/messages-db.ts";
import { quickCheckOffThread } from "./quick-check-thread.ts";
import { countsOf, defaultChecks, reportLines, resultOf, runDoctor, type RunDoctorOptions } from "./run.ts";
import type { DoctorReport } from "./types.ts";

export const DOCTOR_STATE_FILE = "doctor-state.json";

/** For the health report: counts and check names, never a path or a file's contents. */
export type DoctorSummary = {
  /** When the doctor last ran on this folder, and for which version. */
  at: string;
  version: string;
  checked: number;
  fixed: string[];
  problems: string[];
  /** Whether it ran as this server started (false: it ran at an earlier start of this version). */
  thisStart: boolean;
};

type DoctorState = { version: string; summary: Omit<DoctorSummary, "thisStart"> };

let current: DoctorSummary | null = null;

export function doctorSummary(): DoctorSummary | null {
  return current;
}

function readState(dataDir: string): DoctorState | null {
  try {
    const state = JSON.parse(readFileSync(join(dataDir, DOCTOR_STATE_FILE), "utf8")) as Partial<DoctorState>;
    return typeof state?.version === "string" && state.summary && typeof state.summary === "object" ? state as DoctorState : null;
  } catch {
    return null;
  }
}

export function summaryOf(report: DoctorReport): Omit<DoctorSummary, "thisStart"> {
  return {
    at: report.at,
    version: report.version,
    checked: report.counts.checked,
    fixed: report.checks.filter((result) => result.repaired).map((result) => result.id),
    problems: report.checks.filter((result) => result.status === "problem" || result.status === "failed").map((result) => result.id),
  };
}

/** SQLite's check of messages.db, when the server runs it after listening, starts this long after: past the first requests. */
export const MESSAGES_DB_CHECK_AFTER_MS = 10_000;
/** A check that found the file held (the server's own connection, now that it runs) is tried again, then reported as is. */
const BUSY_TRIES = 4, BUSY_RETRY_MS = 30_000;

export type DoctorStartOptions = Partial<RunDoctorOptions> & {
  log?: (line: string) => void;
  /** Calls its argument once the server listens. Given, SQLite's check of messages.db runs then, on its own thread, unless
   * the log is large enough to be folded back now; this version is recorded, and the summary line logged, after it. */
  listening?: (run: () => void) => void;
  /** Tests: SQLite's check, and the waits before it and between tries of a held file. */
  quickCheck?: (file: string, busyTimeoutMs: number) => Promise<Verdict>;
  waits?: { afterMs: number; busyMs: number };
};

function finish(dataDir: string, version: string, state: DoctorState | null, report: DoctorReport, log: (line: string) => void): DoctorSummary {
  log(`[doctor] ${state ? `first start of ${version} (last: ${state.version})` : `first start of ${version}`}: ${report.counts.checked} checks, ${report.counts.fixed} fixed, ${report.counts.problems} need a person${report.backup ? `; what was changed was copied to ${report.backup} first` : ""}.`);
  const summary = summaryOf(report);
  current = { ...summary, thisStart: true };
  try {
    writeFileAtomic(join(dataDir, DOCTOR_STATE_FILE), `${JSON.stringify({ version, summary } satisfies DoctorState, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    log(`[doctor] could not record this version in ${DOCTOR_STATE_FILE} (${error instanceof Error ? error.message : String(error)}); it runs again at the next start.`);
  }
  return current;
}

async function verdictOf(later: MessagesDbLater, options: DoctorStartOptions): Promise<Verdict> {
  const look = options.quickCheck ?? quickCheckOffThread;
  for (let tries = 1; ; tries++) {
    const verdict = await look(later.file, later.busyTimeoutMs);
    if (verdict?.kind !== "unchecked" || !verdict.busy || tries >= BUSY_TRIES) return verdict;
    await new Promise((resolve) => setTimeout(resolve, options.waits?.busyMs ?? BUSY_RETRY_MS).unref());
  }
}

export function doctorAtStart(dataDir: string, version: string, options: DoctorStartOptions = {}): DoctorSummary | null {
  const log = options.log ?? ((line: string) => console.log(line));
  try {
    const state = readState(dataDir);
    if (state && state.version === version) {
      current = { ...state.summary, thisStart: false };
      return current;
    }
    const deferred = options.listening && !options.checks ? messagesDbCheck({ checkAfterStart: true }) : null;
    const checks = deferred ? defaultChecks().map((check) => (check.id === deferred.id ? deferred : check)) : options.checks;
    const report = runDoctor({ ...options, ...(checks ? { checks } : {}), dataDir, version, mode: "start", fix: true });
    const lines = reportLines(report);
    for (const line of lines) log(`[doctor] ${line}`);
    const later = deferred?.later();
    if (!deferred || !later || !options.listening) return finish(dataDir, version, state, report, log);
    current = { ...summaryOf(report), thisStart: true };
    const settle = async () => {
      try {
        const verdict = await verdictOf(later, options).catch((error: unknown): Verdict => ({ kind: "unchecked", reason: error instanceof Error ? error.message.slice(0, 160) : String(error) }));
        const result = resultOf(deferred, later.finding(verdict));
        report.checks = report.checks.map((one) => (one.id === deferred.id ? result : one));
        report.counts = countsOf(report.checks);
        for (const line of reportLines({ ...report, checks: [result], fix: { asked: false, ran: false } })) log(`[doctor] ${line}`);
        finish(dataDir, version, state, report, log);
      } catch (error) {
        log(`[doctor] did not finish: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    options.listening(() => { setTimeout(() => void settle(), options.waits?.afterMs ?? MESSAGES_DB_CHECK_AFTER_MS).unref(); });
    return current;
  } catch (error) {
    log(`[doctor] did not run: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
