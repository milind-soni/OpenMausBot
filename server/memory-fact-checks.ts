import { statedInConversation } from "./memory-capture.ts";
import type { DreamConversation } from "./memory-dream.ts";
import { redactSecretsInText } from "./redact.ts";

const LOCATION = /https?:\/\/[^\s<>[\]()]+|(?:~\/|(?<![\p{L}\p{N}])\/[\p{L}_.]|[A-Za-z]:\\)[^\s<>[\](),;]*/gu;
const NUMBER = /\p{N}+(?:[.,:/-]\p{N}+)*%?/gu;
const matches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[0].toLowerCase().replace(/[.,:;!?'"]+$/u, ""));

/** With `request`, a quote may be a question (an ask is often one, where a fact never is); every other check holds. A fact
 * citing a chat that keeps its own notes (`scoped`) is refused: only an ask may come from one. */
export function checkDreamFacts(text: string, from: readonly number[], evidence: readonly string[] | undefined, chats: readonly DreamConversation[], request = false): boolean {
  if (!evidence || evidence.length !== from.length || redactSecretsInText(text) !== text) return false;
  if (!request && from.some((n) => chats[n - 1]?.scoped)) return false;
  for (let i = 0; i < from.length; i++) {
    const quote = evidence[i];
    if (!quote?.trim()) return false;
    const stated = chats[from[i]! - 1]?.lines.some((line) => line.by === "person" && line.text.includes(quote)
      && statedInConversation({ text, kind: "fact", aboutUser: false, evidence: quote }, [{ person: line.text, bot: "" }], true, request));
    if (!stated) return false;
  }
  const source = evidence.join("\n");
  return [NUMBER, LOCATION].every((pattern) => matches(text, pattern).every((value) => matches(source, pattern).includes(value)));
}
