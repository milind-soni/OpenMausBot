// An engine's own plan or task list (Claude's TodoWrite, Codex's turn/plan/updated, an ACP `plan` update), written as the
// checklist a step's detail shows: `- [x]` done, `- [~]` in hand, `- [ ]` still to do.

type Mark = "done" | "doing" | "todo";

const MARKS: Record<Mark, string> = { done: "- [x]", doing: "- [~]", todo: "- [ ]" };

/** Every engine's status words: Claude and ACP say in_progress, Codex inProgress. */
function mark(status: unknown): Mark {
  if (status === "completed") return "done";
  return status === "in_progress" || status === "inProgress" ? "doing" : "todo";
}

/** `text` names each entry's words: `content` for Claude and ACP, `step` for Codex. Null when no entry has words. */
export function planChecklist(entries: unknown, text: "content" | "step" = "content"): string | null {
  if (!Array.isArray(entries)) return null;
  const lines = entries.flatMap((entry) => {
    const fields = entry !== null && typeof entry === "object" ? entry as Record<string, unknown> : {};
    const words = typeof fields[text] === "string" ? (fields[text] as string).replace(/\s+/g, " ").trim() : "";
    return words ? [`${MARKS[mark(fields.status)]} ${words}`] : [];
  });
  return lines.length ? lines.join("\n") : null;
}

/** Claude's TodoWrite input as a checklist; null for any other tool. */
export function todoChecklist(tool: string, input: unknown): string | null {
  if (tool !== "TodoWrite" || input === null || typeof input !== "object") return null;
  return planChecklist((input as { todos?: unknown }).todos);
}

/** For an engine that sends its whole list on every change: the checklist only when it reads differently from the last. */
export function planChanges(text: "content" | "step" = "content"): (entries: unknown) => string | null {
  let last: string | null = null;
  return (entries) => {
    const plan = planChecklist(entries, text);
    if (plan === null || plan === last) return null;
    last = plan;
    return plan;
  };
}
