import { createHash } from "node:crypto";

import { isRetired, type MemoryEntryLine } from "./memory-entries.ts";
import { applyTidy, contradictionBudget, contradictionCandidates, contradictionPrompt, parseContradictions, planChanges, PROMPT_ENTRIES, type Contradiction, type TidyPlan } from "./memory-tidy.ts";
import type { ArchiveFile } from "./workspace.ts";

/** Archived entries per contradiction check, beside MEMORY.md's newest; the rest wait for the next tidy-ups. */
export const ARCHIVE_CHECK_ENTRIES = 120;

export interface ArchiveTidyState {
  /** Where the next check starts, counted in live archived entries. */
  cursor: number;
  /** The archive and MEMORY.md as of the last check that reached the archive's end; unchanged, they are not checked again. */
  checked?: string;
}

export interface ArchiveTidyInput {
  today: string;
  files: readonly ArchiveFile[];
  state: ArchiveTidyState;
  memory: () => string;
  checksLeft: number;
  deadline: number;
  ask: (prompt: string, remainingMs: number) => Promise<string | null>;
  stopped: () => boolean;
  write: (file: ArchiveFile, text: string, before: string) => Promise<void>;
}

export interface ArchiveTidyReport {
  checks: number;
  deferredChecks: number;
  superseded: number;
  deferred: number;
  answered: boolean;
  stopped: boolean;
}

/** Strikes only archived entries: the first `archived` of `listed` come from the archive, the rest from MEMORY.md, whose own
 * check decides its entries. */
export function archivePlan(pairs: readonly Contradiction[], listed: readonly MemoryEntryLine[], archived: number): TidyPlan {
  const budget = Math.max(1, contradictionBudget(archived));
  const touched = new Set<number>();
  const superseded: TidyPlan["superseded"] = [];
  let deferred = 0;
  for (const pair of pairs) {
    const [win, lose] = pair.keep === "a" ? [pair.a, pair.b] : [pair.b, pair.a];
    if (lose >= archived || touched.has(lose) || touched.has(win)) continue;
    if (superseded.length >= budget) {
      deferred += 1;
      continue;
    }
    superseded.push({ loser: listed[lose]!, winner: listed[win]!, ...(pair.remainder ? { remainder: pair.remainder } : {}) });
    touched.add(lose);
    touched.add(win);
  }
  return { expired: [], duplicates: [], superseded, deferred };
}

/** The contradiction check for archived entries, a window at a time, each against MEMORY.md's newest entries. */
export async function tidyArchive(input: ArchiveTidyInput): Promise<ArchiveTidyReport> {
  const { today, state } = input;
  const report: ArchiveTidyReport = { checks: 0, deferredChecks: 0, superseded: 0, deferred: 0, answered: false, stopped: false };
  for (const file of input.files) {
    const fingerprint = () => createHash("sha256").update(`${file.name}\0${file.read() ?? ""}\0${input.memory()}`).digest("base64url");
    const before = file.read();
    if (before === null) continue;
    const archived = contradictionCandidates(before, today).filter((entry) => !isRetired(entry));
    if (archived.length < 2 || (state.cursor === 0 && state.checked === fingerprint())) continue;
    const remaining = input.deadline - Date.now();
    if (report.checks >= input.checksLeft || remaining <= 0) {
      report.deferredChecks++;
      continue;
    }
    report.checks++;
    const start = state.cursor < archived.length ? state.cursor : 0;
    const window = archived.slice(start, start + ARCHIVE_CHECK_ENTRIES);
    const listed = [...window, ...contradictionCandidates(input.memory(), today).slice(-(PROMPT_ENTRIES - window.length))];
    const answer = await input.ask(contradictionPrompt(listed), remaining);
    if (input.stopped()) return { ...report, stopped: true };
    if (answer === null || file.read() !== before) {
      report.deferredChecks++;
      continue;
    }
    report.answered = true;
    state.cursor = start + window.length >= archived.length ? 0 : start + window.length;
    const plan = archivePlan(parseContradictions(answer, listed.length), listed, window.length);
    report.superseded += plan.superseded.length;
    report.deferred += plan.deferred;
    if (planChanges(plan)) await input.write(file, applyTidy(before, plan, today).text, before);
    if (state.cursor === 0) state.checked = fingerprint();
  }
  return report;
}
