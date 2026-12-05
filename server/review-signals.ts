// The idea of gating the background skill review on what a turn showed comes from Hermes
// Agent's review cadence (agent/review_signals.py, MIT, Copyright (c) 2025 Nous Research);
// the signals themselves are OpenMausBot's.
import type { ReviewMessage } from "./skill-review.ts";

export type ReviewSignal = "asked" | "remember" | "correction" | "tool-recovery";

const REFINE = /^\s*\/refine(?:\s|$)\s*([\s\S]*)$/i;
const FOCUS_MAX_CHARS = 500;

const REMEMBER = /\b(remember|from now on|next time|going forward|in (the )?future|don'?t forget|keep in mind|always (do|use|write|put|send)|never (do|use|write|put|send))\b/i;
const CORRECTION = /^\s*(no\b(?![\s,]+(problem|worries|thanks|rush|need)\b)|nope\b|wrong\b|not like that|not what i (asked|wanted|meant)|that'?s (not|wrong)|stop\b|don'?t\b(?!\s+worry\b)|instead\b|actually\b|i said\b|i asked\b)|\b(too (long|short|verbose|wordy|formal|casual)|shorter|more concise|less (detail|text|verbose)|you (forgot|missed|ignored)|that'?s not (right|correct|what))\b/i;
export const RECOVERY_FAILURES = 2;

function personTexts(messages: readonly ReviewMessage[], turnId: string): string[] {
  const start = messages.findIndex((message) => message.turnId === turnId);
  const end = start >= 0 ? start : messages.length;
  const texts: string[] = [];
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user" && message.kind === "text" && message.text?.trim()) texts.unshift(message.text);
    else if (message.role === "bot" && message.kind === "text") break;
  }
  return texts;
}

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
  const asked = personTexts(messages, turnId);
  if (asked.some((text) => REMEMBER.test(text))) return "remember";
  if (asked.some((text) => CORRECTION.test(text))) return "correction";
  if (toolRecovered(messages, turnId, botId, room)) return "tool-recovery";
  return null;
}
