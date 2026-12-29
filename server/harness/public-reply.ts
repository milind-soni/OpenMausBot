// A reply's runtime events as every client receives them: a finished reply's text as its saved message holds it (the
// goal envelope out, credentials and held secrets masked), so the streamed bubble is swapped for the same words; and a
// room reply's words naming the member who speaks them. Streamed words themselves go out as the engine writes them.
import type { RuntimeEvent } from "../contracts.ts";
import { redactSecrets, redactSecretsInText } from "../redact.ts";
import { visibleCoordinatorText } from "../group-goal-run.ts";

/** A finished reply as its saved message holds it. */
export function savedReplyText(text: string, botId?: string): string {
  return redactSecretsInText(text.includes("openmaus-goal>") ? visibleCoordinatorText(text) : text, botId);
}

export function publicReplyEvent(event: RuntimeEvent, speakerId?: string, botId?: string): RuntimeEvent {
  if (event.type.startsWith("subagent.")) return redactSecrets(event) as RuntimeEvent;
  if (event.type === "item.completed" && event.itemType === "assistant_text") return { ...event, text: savedReplyText(event.text, botId) };
  if (event.type === "content.delta" && event.streamKind === "assistant_text" && speakerId) return { ...event, botId: speakerId };
  return event;
}

export function wantsJsonOnly(request: string): boolean {
  if (!/\bjson\b/i.test(request)) return false;
  const instruction = request.replace(/ ?\b(?:without|no|(?<!(?:not|never|don[’\x27]t)\s)(?:avoid|omit|skip)|(?:do not|don['’]t|never) (?:add|include|use)) (?:a |any )?(?:json )?(?:fenced (?:json|code)(?: blocks?)?|markdown(?: fences)?|code (?:blocks?|fences?)|fences?)\b/gi, "");
  if (/\b(?:code\s+(?:blocks?|fences?)|fenced\s+(?:json|code)|markdown\s+fences?)\b/i.test(instruction)) return false;
  return /(?:^|[.!?]\s+)(?:please\s+)?(?:return|reply(?: with)?|respond(?: with)?|output|emit)\s+(?:only (?:valid |raw )?json|(?:valid |raw )?json only)(?=[.!?,:]|\s+(?:with|using|containing)\b|\s*$)/i.test(instruction)
    && !/\b(?:with|in|inside|within|using|use|include|as|add)\s+(?:(?:an?|the)\s+)?(?:json\s+)?(?:markdown|fences?|fenced)\b/i.test(instruction);
}

export function formatCompletedReply(event: RuntimeEvent, jsonOnly: boolean): RuntimeEvent {
  if (!jsonOnly || event.type !== "item.completed" || event.itemType !== "assistant_text") return event;
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(event.text.trim());
  if (!match) return event;
  const text = match[1]!.trim();
  try {
    JSON.parse(text);
    return { ...event, text };
  } catch {
    return event;
  }
}
