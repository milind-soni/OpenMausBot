// Waiting for a cloud computer to be ready (boat.ts's waitReady), and what each wait that ended without a ready computer
// saw. "The cloud computer did not wake" stands for several failures: a computer the provider kept reading `archiving`,
// resumes it answered "not yet" until the budget ran out, a resume refused by a plan limit, a relay that did not answer.
// Each wait's own record (WakeMiss) says which, for the operators' log and for the decision to replace a computer that
// never wakes (boat-wake-heal.ts). It is kept in memory, per computer, until a wait finds that computer ready.
//
// A computer the provider reads `archiving` used to be read until the budget ran out, with no resume ever sent: one that
// stays `archiving` (its archive never finishes) never woke, and no wake request reached the Cloud's relay at all. Once it
// has read `archiving` for ARCHIVING_TAKE_BACK_MS (or, in a wait shorter than that, by its last read but one; or since the
// relay first saw it so, its `stateSince`, across waits), one resume is sent, as the browser sandbox's own wait does
// for a sandbox still stopping (cloud-browser/remote.ts); never more than one per wait, since the provider counts every
// resume as a start. Its answer never ends the wait: a refusal of it is recorded and the wait goes on as before.

const READY = new Set(["idle", "ready", "running"]);
const TERMINAL = new Set(["error", "cancelled"]);
/** Longer than an archive takes (stop to `archived` in about 5 s, the snapshots in tests 5 to 60 s): a computer still
 * `archiving` after this, in one wait, is taken back with one resume. */
export const ARCHIVING_TAKE_BACK_MS = 60_000;
const POLL_MS = 2_500;
const MAX_KEPT = 256;

/** What one wait that ended without a ready computer saw. */
export interface WakeMiss {
  boxId: string;
  /** When the wait began and ended. */
  began: number;
  at: number;
  /** The provider's state at the wait's last read that gave one; null when none did. */
  state: string | null;
  /** How long the reads gave that state without a change: in this wait, or since the relay first saw it so (`stateSince`). */
  stateMs: number;
  /** Since when the relay has seen that state, when it said (Cloud relays since 16 Dec 2026). */
  stateSince?: number;
  /** Resumes sent in this wait (`takeBack`: one for a computer still `archiving`), and the last one's answer. */
  resumes: number;
  takeBack?: true;
  /** The provider accepted one of this wait's resumes (2xx). */
  accepted?: true;
  /** When the relay says the provider last accepted a resume of it, as its first read in this wait gave it (Cloud relays
   * since 17 Dec 2026): one after the wait before means something else woke it in between. */
  resumedBefore?: number;
  resume?: WakeAnswer;
  /** The wait ended on an error, not its budget: the relay's or the provider's refusal, or no answer at all. */
  error?: WakeAnswer & { message: string };
}

/** A relay or provider answer, as far as it says why. `cannotWake`: the Cloud's relay answers this computer's resumes
 * itself, since the provider refused them the same way for minutes (its `retryable: false`). */
export interface WakeAnswer {
  status?: number; code?: string; reason?: string; cannotWake?: true;
  /** When the relay next asks the provider (a cannot-wake hold), or when a plan limit lifts. */
  retryAt?: string; resetsAt?: string;
  /** The relay's own typed reason (boat-wake-reason.ts), when it sent one. */
  wake?: unknown;
}

export interface WaitForReadyDeps {
  read(path: string, init: RequestInit): Promise<{ ok: boolean; status: number; body: any }>;
  /** The error a refused resume ends the wait with. */
  refusal(status: number, body: unknown): Error;
  /** Throws once a deletion of this computer is under way. */
  fence(): void;
  /** The wait is no longer wanted (a run cancelled meanwhile): no resume is sent after it aborts, and the wait ends. */
  signal?: AbortSignal;
}

const misses = new Map<string, WakeMiss>();
/** When the provider last said each computer stops by itself (its `archiveAfter`), from any read of it. */
const deadlines = new Map<string, number>();

/** Notes the provider's own auto-stop deadline from a sandbox object it returned; returns the object as it is. */
export function noteDeadline<T>(box: T): T {
  const found = box as { id?: unknown; archiveAfter?: unknown } | null;
  if (found && typeof found.id === "string") {
    const at = typeof found.archiveAfter === "string" ? Date.parse(found.archiveAfter) : NaN;
    if (Number.isFinite(at)) deadlines.set(found.id, at); else if (found.archiveAfter === null) deadlines.delete(found.id);
    if (deadlines.size > MAX_KEPT) deadlines.delete(deadlines.keys().next().value!);
  }
  return box;
}

/** When the provider last said this computer stops by itself; null when it never said. */
export const deadlineOf = (boxId: string): number | null => deadlines.get(boxId) ?? null;

/** This computer's last wait that ended without it ready, if it ended at or after `since`. */
export function wakeMissOf(boxId: string, since = -Infinity): WakeMiss | null {
  const miss = misses.get(boxId);
  return miss && miss.at >= since ? miss : null;
}

function keep(miss: WakeMiss): void {
  misses.delete(miss.boxId);
  if (misses.size >= MAX_KEPT) misses.delete(misses.keys().next().value!);
  misses.set(miss.boxId, miss);
}

const text = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value) ? value : undefined;

/** The status and the relay's code, `reason` and `retryable` from an answer body (at its top or in its `error`). */
export function wakeAnswerOf(status: number | undefined, body: unknown): WakeAnswer {
  const top = body && typeof body === "object" ? body as Record<string, any> : {};
  const nested = top.error && typeof top.error === "object" ? top.error as Record<string, any> : {};
  const code = text(top.code, /^[a-z0-9_.-]{1,64}$/) ?? text(nested.code, /^[a-z0-9_.-]{1,64}$/) ?? text(top.error, /^[a-z0-9_.-]{1,64}$/);
  const reason = text(top.reason, /^[a-z_]{1,32}$/) ?? text(nested.reason, /^[a-z_]{1,32}$/);
  const cannotWake = top.retryable === false || nested.retryable === false || Boolean(top.cannotWake ?? nested.cannotWake);
  const retryAt = text(top.cannotWake?.retryAt ?? nested.cannotWake?.retryAt, /^[0-9TZ:.+-]{10,40}$/), resetsAt = text(top.resetsAt ?? nested.resetsAt, /^[0-9TZ:.+-]{10,40}$/);
  const wake = top.wake ?? nested.wake;
  return { ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}), ...(reason ? { reason } : {}), ...(cannotWake ? { cannotWake: true as const } : {}),
    ...(retryAt ? { retryAt } : {}), ...(resetsAt ? { resetsAt } : {}), ...(wake && typeof wake === "object" ? { wake } : {}) };
}

/** A thrown error's answer: the resume's own when this wait refused it (`wakeAnswer`), else what the error carries. */
export function errorAnswer(error: unknown): WakeAnswer & { message: string } {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
  const own = (error as { wakeAnswer?: WakeAnswer } | null)?.wakeAnswer;
  if (own) return { ...own, message };
  const found = error as { boatStatus?: unknown; status?: unknown; boatCode?: unknown; boatLimit?: { reason?: unknown } } | null;
  const status = typeof found?.boatStatus === "number" ? found.boatStatus : typeof found?.status === "number" ? found.status : undefined;
  const code = text(found?.boatCode, /^[a-z0-9_.-]{1,64}$/), reason = text(found?.boatLimit?.reason, /^[a-z_]{1,32}$/);
  return { ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}), ...(reason ? { reason } : {}), message };
}

/** One line for the operators' log: what the wait saw, never the provider's own words beyond its code. */
export function describeWakeMiss(miss: WakeMiss | null): string {
  if (!miss) return "no wait was recorded (the computer was not found when it was to be woken)";
  const answer = (found: WakeAnswer) => [found.status ?? "no answer", found.code, found.reason, found.cannotWake ? "cannot wake" : undefined].filter(Boolean).join(" ");
  const parts = [miss.state === null ? "its state could not be read" : `the provider read it ${miss.state} for ${Math.round(miss.stateMs / 1000)} s`];
  parts.push(miss.resumes === 0 ? "no resume was sent" : `${miss.resumes} resume${miss.resumes === 1 ? "" : "s"} sent${miss.takeBack ? " (one taken back while archiving)" : ""}, the last answered ${answer(miss.resume ?? {})}`);
  if (miss.error) parts.push(`the wait ended on ${answer(miss.error)}: ${miss.error.message}`);
  return parts.join("; ");
}

/** Reads the computer until the provider reports it ready (its sandbox object) or `budgetMs` runs out (null). A computer
 * read `archived` is resumed (a 409, a wake already under way, is ignored; another refusal under 500 ends the wait; a 5xx is
 * tried again at the next read and thrown if nothing better came). */
export async function waitForReady(deps: WaitForReadyDeps, boxId: string, budgetMs: number) {
  deps.fence();
  const began = Date.now(), deadline = began + budgetMs;
  // A wait shorter than the take-back's minute (a team computer's, a command's) takes back by its last read but one.
  const takeBackAfter = Math.min(ARCHIVING_TAKE_BACK_MS, Math.max(0, budgetMs - 2 * POLL_MS));
  const untilDeadline = () => AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  const outOfTime = (error: unknown) => error instanceof Error && error.name === "TimeoutError";
  const miss: WakeMiss = { boxId, began, at: began, state: null, stateMs: 0, resumes: 0 };
  let resumeFailure: Error | null = null, stateSince = began;
  const resume = async (takeBack: boolean) => {
    if (takeBack) miss.takeBack = true;
    // Counted before its answer: one that gets none is still a resume the provider may have taken.
    miss.resumes += 1;
    miss.resume = {};
    const resumed = await deps.read(`/sandboxes/${boxId}/resume`, { method: "POST", signal: untilDeadline() });
    miss.resume = wakeAnswerOf(resumed.status, resumed.body);
    if (resumed.ok) { resumeFailure = null; miss.accepted = true; }
    else if (resumed.status !== 409 && !takeBack) {
      // The refusal carries this resume's own answer, so whoever reads the error gets its typed reason (boat-wake-reason.ts).
      const refusal = Object.assign(deps.refusal(resumed.status, resumed.body), { wakeAnswer: miss.resume });
      if (resumed.status < 500) throw refusal;
      resumeFailure = refusal;
    }
  };
  try {
    while (Date.now() < deadline && !deps.signal?.aborted) {
      deps.fence();
      const { body } = await deps.read(`/sandboxes/${boxId}`, { signal: untilDeadline() });
      const state = body?.sandbox?.state;
      if (READY.has(state)) { misses.delete(boxId); return noteDeadline(body.sandbox); }
      if (typeof state === "string" && state !== miss.state) { miss.state = state; stateSince = Date.now(); }
      const resumedAt = typeof body?.sandbox?.resumedAt === "string" ? Date.parse(body.sandbox.resumedAt) : NaN;
      if (miss.resumedBefore === undefined && miss.resumes === 0 && Number.isFinite(resumedAt)) miss.resumedBefore = resumedAt;
      // The relay's own sighting carries across waits and restarts: a computer stopping for an hour is not a minute old here.
      const seenSince = typeof body?.sandbox?.stateSince === "string" ? Date.parse(body.sandbox.stateSince) : NaN;
      if (Number.isFinite(seenSince) && seenSince <= Date.now()) { miss.stateSince = seenSince; stateSince = Math.min(stateSince, seenSince); }
      miss.stateMs = Date.now() - stateSince;
      if (TERMINAL.has(state)) { miss.at = Date.now(); keep(miss); return null; }
      // Boat: an archived sandbox is resumed; one still archiving only once it stayed so (above); 409 races a wake under way.
      if (deps.signal?.aborted) break;
      if (state === "archived") await resume(false);
      else if (state === "archiving" && !miss.takeBack && miss.stateMs >= takeBackAfter) await resume(true);
      await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(0, deadline - Date.now()))));
    }
  } catch (error) {
    if (!outOfTime(error)) { miss.error = errorAnswer(error); miss.at = Date.now(); keep(miss); throw error; }
  }
  miss.at = Date.now();
  if (resumeFailure) miss.error = errorAnswer(resumeFailure);
  keep(miss);
  if (resumeFailure) throw resumeFailure;
  return null;
}
