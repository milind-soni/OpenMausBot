// The header server/routine-execution.ts (routineHeader + "Trigger id:") puts before a routine's prompt.
const HEADER = /^\[(?:Scheduled routine|Routine) ("(?:[^"\\]|\\.)*") — do this now:\]\n(?:Trigger id: [^\n]*\n)?/u;

/** A view only: a routine run's turn text as its name and the person's prompt; the stored message is untouched. */
export function routineMessageView(text: string): { name: string; prompt: string } | null {
  const match = HEADER.exec(text);
  if (!match) return null;
  try {
    return { name: JSON.parse(match[1]!) as string, prompt: text.slice(match[0].length) };
  } catch {
    return null;
  }
}
