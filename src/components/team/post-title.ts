import { splitTranscriptCitations, withoutCutCitationMarker } from "@/lib/citations";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { localizedTaskTitle } from "@/lib/task-title";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";

const UNNAMED = new Set(["New thread", "New task"]);
const MARKUP = /^<(?:attached-|pasted-text|!--)/;
const flat = (text: string) => text.replace(/\s+/g, " ").trim().toLocaleLowerCase();

/** What a line says, without the markers an attachment or a quote leaves in a person's text. */
export function wordsOf(line: { text: string; clipped?: boolean }, bot: boolean): string {
  const text = (bot ? stripLeakedSystemHarnessMessages(line.text) : splitTranscriptAttachments(splitTranscriptCitations(line.clipped ? withoutCutCitationMarker(line.text) : line.text).display).display).trim();
  return text && line.clipped ? `${text}…` : text;
}

/** A post's title where it says more than the post's own first words, which name it until a person or an AI does. */
export function postTitle(title: string | undefined, words: string): string | null {
  const said = title?.trim();
  if (!said || UNNAMED.has(said) || MARKUP.test(said)) return null;
  const stem = flat(said.replace(/…$/, ""));
  return stem && flat(words).startsWith(stem) ? null : localizedTaskTitle(said);
}
