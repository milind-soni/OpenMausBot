/** True for an absolute http or https address that a chat line may open as a link. */
export function isWebLink(value: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** The address when the pasted text is one http or https URL and nothing else; null for any other paste. */
export function pastedWebLink(pasted: string): string | null {
  const trimmed = pasted.trim();
  return isWebLink(trimmed) ? trimmed : null;
}

/**
 * The text that replaces a selection when one web address is pasted over it: `[selection](url)`, with the selection's
 * outer spaces kept outside the link. Null when the selection is empty, spans lines, or is itself a web address, so the
 * paste stays an ordinary paste.
 */
export function linkOverSelection(selection: string, pasted: string): string | null {
  const url = pastedWebLink(pasted);
  const label = selection.trim();
  if (!url || !label || /[\r\n]/.test(selection) || pastedWebLink(label)) return null;
  const destination = url.replace(/\\|&(?=(?:[a-z][a-z0-9]*|#\d+|#x[\da-f]+);)/gi, "\\$&")
    .replace(/\(/g, "%28").replace(/\)/g, "%29");
  const lead = selection.slice(0, selection.indexOf(label));
  const trail = selection.slice(lead.length + label.length);
  return `${lead}[${label.replace(/[[\]\\]/g, "\\$&")}](${destination})${trail}`;
}

/**
 * Links the field's selection when the paste is one web address, and says whether it did; the caller then cancels the
 * browser's own paste. `write` sets the value and caret where the browser cannot make the edit itself.
 */
export function pasteLinkOverSelection(
  field: HTMLTextAreaElement,
  pasted: string,
  write: (value: string, caret: number) => void,
): boolean {
  const link = linkOverSelection(field.value.slice(field.selectionStart, field.selectionEnd), pasted);
  if (!link) return false;
  insertKeepingUndo(field, link, write);
  return true;
}

/**
 * Puts `text` in place of the field's selection. The browser's `insertText` command records the edit in the field's own
 * Undo history, which a value set from script loses; where the command is missing or refused, `fallback` gets the new
 * value and caret to set instead.
 */
export function insertKeepingUndo(
  field: HTMLTextAreaElement,
  text: string,
  fallback: (value: string, caret: number) => void,
): void {
  const start = field.selectionStart;
  const end = field.selectionEnd;
  if (typeof document.execCommand === "function" && document.execCommand("insertText", false, text)) return;
  fallback(field.value.slice(0, start) + text + field.value.slice(end), start + text.length);
}
