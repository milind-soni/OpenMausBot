// The idea of gating the background skill review on what a turn showed comes from Hermes
// Agent's review cadence (agent/review_signals.py, MIT, Copyright (c) 2025 Nous Research);
// the signals themselves are OpenMausBot's.
import type { ReviewMessage } from "./skill-review.ts";

// Only an explicit ask (/refine, Review this now) or a tool that recovered counts: words in a
// message (no, stop, remember...) never start a review.
export type ReviewSignal = "asked" | "tool-recovery";

const REFINE = /^\s*\/refine(?:\s|$)\s*([\s\S]*)$/i;
const FOCUS_MAX_CHARS = 500;

export const RECOVERY_FAILURES = 2;

export function toolRecovered(messages: readonly ReviewMessage[], turnId: string, botId: string, room: boolean): boolean {
  const failures = new Map<string, number>();
  for (const message of messages) {
    if (message.kind !== "activity" || message.turnId !== turnId || !message.tool?.name || message.tool.setup) continue;
    if (room && message.from?.botId !== botId) continue;
    const name = message.tool.name;
    if (message.tool.ok === false) failures.set(name, (failures.get(name) ?? 0) + 1);
    else if (message.tool.ok === true && (failures.get(name) ?? 0) >= RECOVERY_FAILURES) return true;
  }
  return false;
}

export function refineFocus(text: string): string | null {
  const refine = REFINE.exec(text);
  return refine ? refine[1]!.trim().slice(0, FOCUS_MAX_CHARS) : null;
}

export function reviewSignal(messages: readonly ReviewMessage[], turnId: string, botId: string, room: boolean): ReviewSignal | null {
  if (toolRecovered(messages, turnId, botId, room)) return "tool-recovery";
  return null;
}
