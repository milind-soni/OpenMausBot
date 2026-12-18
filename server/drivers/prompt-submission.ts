import type { SendTurnInput } from "../contracts.ts";

export type PromptSubmission = Pick<SendTurnInput, "promptRefusal" | "onPromptSubmitted">;

export function assertPromptAllowed({ promptRefusal }: Pick<PromptSubmission, "promptRefusal">): void {
  const refusal = promptRefusal?.();
  if (refusal) throw new Error(refusal);
}

/** Report a dispatch once, and stop applying the live refusal after the prompt went out. */
export function promptDispatchTracker(opts?: { onDispatched?: () => void; promptRefusal?: () => string | undefined }) {
  let promptSubmitted = false;
  return {
    onPromptSubmitted: () => { if (promptSubmitted) return; promptSubmitted = true; opts?.onDispatched?.(); },
    promptRefusal: opts?.promptRefusal ? () => promptSubmitted ? undefined : opts.promptRefusal?.() : undefined,
  };
}

/** Claude writes its prompt later; a refused first write settles the turn as unsent. */
export function refuseClaudePrompt(turn: { sent?: boolean; input: Pick<SendTurnInput, "promptRefusal"> }, refuse: (message: string) => void): boolean {
  const refusal = turn.sent ? undefined : turn.input.promptRefusal?.();
  if (!refusal) return false;
  refuse(refusal);
  return true;
}

/** Record the prompt state a Claude session reports at its first submission. */
export function noteClaudePromptSubmitted(session: { volatile: string | null; roster: { now: string } }, input: Pick<SendTurnInput, "systemVolatile" | "systemRoster" | "onPromptSubmitted">): void {
  session.volatile = input.systemVolatile ?? "";
  session.roster.now = input.systemRoster ?? "";
  input.onPromptSubmitted?.();
}
