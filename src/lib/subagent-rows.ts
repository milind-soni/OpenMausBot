import { useCallback, useMemo, useRef } from "react";
import type { Message } from "@/state/store";
import { sameItems } from "@/state/store-select";

type Subagent = NonNullable<Message["subagent"]>;
export type SubagentsByParent = Map<string, Subagent[]>;
const NO_SUBAGENTS: readonly Subagent[] = [];

function subagentRows(transcript: readonly Message[]): readonly Message[] {
  return transcript.filter((row) => row.kind === "subagent");
}

function indexSubagents(rows: readonly Message[]): SubagentsByParent {
  const byParent: SubagentsByParent = new Map();
  for (const row of rows) {
    if (!row.turnId || !row.subagent?.parentItemId) continue;
    const key = `${row.turnId}:${row.subagent.parentItemId}`, list = byParent.get(key);
    if (list) list.push(row.subagent); else byParent.set(key, [row.subagent]);
  }
  return byParent;
}

function subagentsFor(index: SubagentsByParent, step: Message): readonly Subagent[] {
  return (step.turnId && step.tool?.itemId ? index.get(`${step.turnId}:${step.tool.itemId}`) : undefined) ?? NO_SUBAGENTS;
}

/** Index the transcript's subagent rows, but keep the last index while a patch leaves them all the same. */
export function useSubagentsFor(transcript: readonly Message[]): (step: Message) => readonly Subagent[] {
  const stable = useRef<readonly Message[]>([]), next = subagentRows(transcript);
  if (!sameItems(stable.current, next)) stable.current = next;
  const rows = stable.current, index = useMemo(() => indexSubagents(rows), [rows]);
  return useCallback((step: Message) => subagentsFor(index, step), [index]);
}
