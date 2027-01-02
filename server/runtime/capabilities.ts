// No import from server/drivers: they pull in the whole provider stack.
import { hasNativeAutoReview, supportsApprovalMode } from "../../shared/approval-mode.ts";

export interface EngineCapabilities {
  resume: boolean;
  nativeReviewer: boolean;
  full: boolean;
  edits: boolean;
  subagents: boolean;
}

// transcript: the engine sends the thread as SendTurnInput.transcript messages, so the turn text must not replay it inline too.
type EngineRow = Pick<EngineCapabilities, "resume"> & { transcript?: true; readOnlyFollowup?: true };

const CHAT_ROW: EngineRow = { resume: false, transcript: true };

const ENGINES: Readonly<Record<string, EngineRow>> = {
  claudeAgent: { resume: true },
  codex: { resume: true, readOnlyFollowup: true },
  piAgent: { resume: true },
  ompAgent: { resume: true },
  mistralVibeAgent: { resume: true },
  antigravityAgent: { resume: true },
  grokBuild: { resume: true },
  grokAgent: { resume: true },
  geminiAgent: { resume: true },
  kimiAgent: { resume: true },
  droidAgent: { resume: true },
  museCode: { resume: true },
  opencodeGo: { resume: true },
  qwenAgent: { resume: true },
  hermesAgent: { resume: true },
  deepseekAgent: { resume: true },
  clineAgent: { resume: true },
  copilotAgent: { resume: true },
  commandCodeAgent: { resume: true },
  minimaxCodeAgent: { resume: true },
  qoderAgent: { resume: true },
  kiroAgent: { resume: true },
  devinAgent: { resume: true },
  customAcp: { resume: true },
  "openai-compat": CHAT_ROW,
  grok: CHAT_ROW,
  minimax: CHAT_ROW,
  mistral: CHAT_ROW,
  cerebras: CHAT_ROW,
  groq: CHAT_ROW,
  greenference: CHAT_ROW,
  modelgo: CHAT_ROW,
  meta: CHAT_ROW,
};

export function replaysTranscriptNatively(driverKind: string | undefined): boolean {
  return driverKind !== undefined && Object.hasOwn(ENGINES, driverKind) && ENGINES[driverKind]!.transcript === true;
}

export const ENGINE_KINDS: readonly string[] = Object.keys(ENGINES);
export function supportsReadOnlyFollowup(driverKind: string | undefined): boolean {
  return driverKind !== undefined && Object.hasOwn(ENGINES, driverKind) && ENGINES[driverKind]!.readOnlyFollowup === true;
}

export function engineCapabilities(driverKind: string | undefined): EngineCapabilities {
  const row = driverKind !== undefined && Object.hasOwn(ENGINES, driverKind) ? ENGINES[driverKind] : undefined;
  return {
    resume: row?.resume ?? false,
    nativeReviewer: hasNativeAutoReview(driverKind),
    full: supportsApprovalMode(driverKind, "full"),
    edits: supportsApprovalMode(driverKind, "edits"),
    subagents: driverKind === "claudeAgent",
  };
}
