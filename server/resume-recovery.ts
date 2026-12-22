// Replay safety is classified from the driver's protocol state, never from provider error text (reworded, localized).

export type ResumeFailureClass =
  | "before-accept"
  | "after-accept"
  /** Treated exactly like after-accept: an unproven guess is not a licence to repeat side effects. */
  | "unknown";

export interface ResumeAttemptState {
  attempted: boolean;
  rejected: boolean;
  promptSubmitted: boolean;
  producedOutput: boolean;
}

export function classifyResumeFailure(state: ResumeAttemptState): ResumeFailureClass {
  if (state.producedOutput || state.promptSubmitted) return "after-accept";
  if (state.attempted && state.rejected) return "before-accept";
  return "unknown";
}

export function mayReplay(failure: ResumeFailureClass): boolean {
  return failure === "before-accept";
}

export interface RecoveryPromptInput {
  recoveryText: string | undefined;
  currentText: string;
  failure: ResumeFailureClass;
}

export interface RecoveryPrompt {
  text: string;
  replayed: boolean;
}

export function recoveryPromptFor(input: RecoveryPromptInput): RecoveryPrompt {
  if (!mayReplay(input.failure)) return { text: input.currentText, replayed: false };
  const replay = input.recoveryText?.trim();
  if (!replay || replay === input.currentText.trim()) return { text: input.currentText, replayed: false };
  return { text: replay, replayed: true };
}

export function rebuiltSessionNotice(engine: string): string {
  return `${engine} lost its place in this conversation, so it started again from the chat. It may not remember the results of earlier steps.`;
}

export function busySessionNotice(engine: string): string {
  return `Another ${engine} app has this conversation open, so ${engine} started again from the chat. It may not remember the results of earlier steps.`;
}

export function instructionsOverflowNotice(engine: string): string {
  return `${engine} started a fresh session for this conversation because its instructions had grown too long. Instructions that were already replaced were not carried over.`;
}

/** The notice for a session a driver replaced, naming a busy writer ahead of the other rebuild reasons. */
export function sessionRebuildNotice(engine: string, busy: boolean, droppedSession: string | null): string {
  return busy ? busySessionNotice(engine)
    : droppedSession === "instruction-overflow" ? instructionsOverflowNotice(engine)
    : droppedSession === "instruction-unsupported" ? `${engine} started a fresh session because this version cannot update instructions in an existing session. Update ${engine} to keep the session when instructions change.`
    : rebuiltSessionNotice(engine);
}
