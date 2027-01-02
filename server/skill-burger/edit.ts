// Changes to a saved Skill Burger's steps, from the bot (a person said "if it's support, make a Linear issue") or from a
// one-tap "Add the path" on the card: add a case with its steps, take a case away, or put a condition on a step. Each
// change applies at once and keeps the copy it replaced, so its Undo puts that back.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { caseName, caseOf, onCase, workflowStepSchema, type Workflow, type WorkflowStep } from "../../shared/skill-burger/format.ts";
import type { FileTargetBindings } from "../../shared/skill-burger/file-target.ts";
import { writeFileAtomic } from "../atomic.ts";

const condition = z.object({ $step: z.string(), path: z.string().max(200).optional(), op: z.enum(["eq", "ne", "gt", "lt", "exists"]), value: z.unknown().optional() }).strict();

export const editSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add_case"),
    /** The fork the case belongs to: an existing decide step's id, or a new one placed after `after`. */
    decide: z.object({
      id: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(),
      after: z.string().optional(),
      label: z.string().min(1).max(120).optional(),
      prompt: z.string().min(1).max(2_000).optional(),
      input: z.object({ $step: z.string(), path: z.string().max(200).optional() }).strict().optional(),
    }).strict(),
    case: caseName,
    steps: z.array(z.unknown()).max(20),
  }).strict(),
  z.object({ action: z.literal("remove_case"), decide: z.string(), case: caseName }).strict(),
  z.object({ action: z.literal("set_when"), step: z.string(), when: condition.nullable() }).strict(),
]);
export type WorkflowEdit = z.infer<typeof editSchema>;

const nextId = (workflow: Workflow, stem: string) => {
  const taken = new Set(workflow.steps.map((step) => step.id));
  for (let n = 1; ; n += 1) if (!taken.has(`${stem}${n}`)) return `${stem}${n}`;
};

/** `node` with each {"$step": old} that names one of the added steps pointing at its new id. */
function rewriteRefs(node: unknown, renamed: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(node)) return node.map((item) => rewriteRefs(item, renamed));
  if (!node || typeof node !== "object") return node;
  const record = node as Record<string, unknown>;
  if (typeof record.$step === "string" && renamed.has(record.$step)) return { ...record, $step: renamed.get(record.$step) };
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, rewriteRefs(value, renamed)]));
}

/** The workflow with `edit` made, or what is wrong with it. */
export function applyEdit(workflow: Workflow, edit: WorkflowEdit): Workflow | { error: string } {
  const edited = applyEditWithTargets(workflow, edit);
  return "error" in edited ? edited : edited.workflow;
}

export function retainedFileTargets(workflow: Workflow, fileTargets: FileTargetBindings): FileTargetBindings {
  return Object.fromEntries(workflow.steps.filter((step) => step.kind === "file" && Object.hasOwn(fileTargets, step.id)).map((step) => [step.id, fileTargets[step.id]!]));
}

function renamedFileTargets(fileTargets: FileTargetBindings, renamed: ReadonlyMap<string, string>): FileTargetBindings {
  return Object.fromEntries(Object.entries(fileTargets).filter(([id]) => renamed.has(id)).map(([id, parts]) => [renamed.get(id)!, parts]));
}

export function applyEditWithTargets(workflow: Workflow, edit: WorkflowEdit, fileTargets: FileTargetBindings = {}, addedTargets: FileTargetBindings = {}): { workflow: Workflow; fileTargets: FileTargetBindings } | { error: string } {
  const steps = [...workflow.steps];
  if (edit.action === "set_when") {
    const at = steps.findIndex((step) => step.id === edit.step);
    if (at < 0) return { error: `there is no step ${edit.step}` };
    const { when: _old, ...rest } = steps[at]!;
    steps[at] = (edit.when ? { ...rest, when: edit.when } : rest) as WorkflowStep;
    return { workflow: { ...workflow, steps }, fileTargets };
  }
  if (edit.action === "remove_case") {
    const at = steps.findIndex((step) => step.id === edit.decide);
    const decide = steps[at];
    if (decide?.kind !== "decide") return { error: `there is no decide step ${edit.decide}` };
    const removed = new Set<string>();
    const kept = steps.filter((step) => {
      const on = caseOf(step);
      if (on && ((on.decide === edit.decide && on.case === edit.case) || removed.has(on.decide))) {
        removed.add(step.id);
        return false;
      }
      return true;
    });
    const cases = decide.cases.filter((one) => one !== edit.case);
    const rules = decide.rules?.filter((rule) => rule.case !== edit.case);
    const next = { ...decide, cases, ...(rules ? { rules } : {}), ...(decide.otherwise === edit.case ? { otherwise: undefined } : {}) };
    const edited = { ...workflow, steps: cases.length ? kept.map((step) => (step.id === edit.decide ? next : step)) : kept.filter((step) => step.id !== edit.decide) };
    return { workflow: edited, fileTargets: retainedFileTargets(edited, fileTargets) };
  }
  let decideId = edit.decide.id;
  let at = decideId ? steps.findIndex((step) => step.id === decideId) : -1;
  if (decideId && at < 0) return { error: `there is no decide step ${decideId}` };
  if (at >= 0) {
    const decide = steps[at]!;
    if (decide.kind !== "decide") return { error: `step ${decideId} is not a decide step` };
    if (!decide.cases.includes(edit.case)) steps[at] = { ...decide, cases: [...decide.cases, edit.case].slice(0, 8) };
  } else {
    const after = edit.decide.after ? steps.findIndex((step) => step.id === edit.decide.after) : steps.length - 1;
    if (after < 0) return { error: `there is no step ${edit.decide.after}` };
    decideId = nextId(workflow, "d");
    at = after + 1;
    steps.splice(at, 0, {
      id: decideId, kind: "decide", label: edit.decide.label ?? "Which case is it", cases: [edit.case],
      prompt: edit.decide.prompt ?? `Which case is this? ${edit.decide.label ?? ""}`.trim(), ...(edit.decide.input ? { input: edit.decide.input } : {}),
    });
  }
  const end = (() => {
    let last = at;
    for (let index = at + 1; index < steps.length; index += 1) if (caseOf(steps[index]!)?.decide === decideId) last = index;
    return last;
  })();
  const added: WorkflowStep[] = [];
  const renamed = new Map<string, string>();
  for (const raw of edit.steps) {
    const id = nextId({ ...workflow, steps: [...steps, ...added] }, "c");
    const own = (raw as { id?: unknown }).id;
    if (typeof own === "string") renamed.set(own, id);
    const checked = workflowStepSchema.safeParse({ ...(rewriteRefs(raw, renamed) as object), id, when: onCase(decideId!, edit.case) });
    if (!checked.success) return { error: `a step isn't one a Skill Burger can run: ${checked.error.issues[0]?.message ?? "invalid"}` };
    added.push(checked.data);
  }
  steps.splice(end + 1, 0, ...added);
  return { workflow: { ...workflow, steps }, fileTargets: { ...fileTargets, ...renamedFileTargets(addedTargets, renamed) } };
}

/** The workflow with `fix` (the steps the bot took to get past step `id` when it failed) put just before that step. The
 * step stays: going on from it ran it again, and it worked once the fix was in. The fix steps take ids of their own. */
export function insertFix(workflow: Workflow, id: string, fix: readonly WorkflowStep[]): Workflow | { error: string } {
  const edited = insertFixWithTargets(workflow, id, fix);
  return "error" in edited ? edited : edited.workflow;
}

export function insertFixWithTargets(workflow: Workflow, id: string, fix: readonly WorkflowStep[], fileTargets: FileTargetBindings = {}, addedTargets: FileTargetBindings = {}): { workflow: Workflow; fileTargets: FileTargetBindings } | { error: string } {
  const at = workflow.steps.findIndex((step) => step.id === id);
  if (at < 0) return { error: `there is no step ${id}` };
  if (!fix.length) return { error: "there is no fix to keep" };
  if (workflow.steps.length + fix.length > 40) return { error: "the Skill Burger would have more than 40 steps" };
  const renamed = new Map<string, string>();
  const taken = new Set(workflow.steps.map((step) => step.id));
  for (const step of fix) {
    let n = 1;
    while (taken.has(`${id}_fix${n}`)) n += 1;
    renamed.set(step.id, `${id}_fix${n}`);
    taken.add(`${id}_fix${n}`);
  }
  const fixed = workflow.steps[at]!;
  const added: WorkflowStep[] = [];
  for (const step of fix) {
    const checked = workflowStepSchema.safeParse({ ...(rewriteRefs(step, renamed) as object), id: renamed.get(step.id), ...(fixed.when ? { when: fixed.when } : {}) });
    if (!checked.success) return { error: `a fix step isn't one a Skill Burger can run: ${checked.error.issues[0]?.message ?? "invalid"}` };
    added.push(checked.data);
  }
  return { workflow: { ...workflow, steps: [...workflow.steps.slice(0, at), ...added, ...workflow.steps.slice(at)] }, fileTargets: { ...fileTargets, ...renamedFileTargets(addedTargets, renamed) } };
}

const UNDO_FILE = "skill-burger-edits.json";
const UNDO_KEEP_MS = 24 * 60 * 60_000;

/** What each change replaced, by id, so its Undo can put it back after a restart too. Kept a day on disk. */
export function createEditUndo(root: string, now: () => number = Date.now) {
  type Snapshot = { name: string; previous: Workflow; sha256: string; fileTargets?: FileTargetBindings };
  type Entry = Snapshot & { at: number };
  const file = join(root, UNDO_FILE);
  const read = (): Record<string, Entry> => {
    try {
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry && typeof entry === "object" && now() - (entry as Entry).at <= UNDO_KEEP_MS)) as Record<string, Entry>;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    throw new Error("Invalid edit history");
  };
  const write = (entries: Record<string, Entry>) => {
    mkdirSync(root, { recursive: true });
    writeFileAtomic(file, `${JSON.stringify(entries)}\n`, { mode: 0o600 });
  };
  return {
    keep(name: string, previous: Workflow, sha256: string, fileTargets?: FileTargetBindings): string | undefined {
      try {
        const entries = read();
        const id = randomUUID();
        entries[id] = { name, previous, sha256, fileTargets, at: now() };
        write(entries);
        return id;
      } catch {
        return undefined;
      }
    },
    take(id: string): Snapshot | null {
      const entries = read();
      const entry = entries[id];
      if (!Object.hasOwn(entries, id) || !entry) return null;
      delete entries[id];
      write(entries);
      return { name: entry.name, previous: entry.previous, sha256: entry.sha256, fileTargets: entry.fileTargets };
    },
  };
}
export type EditUndo = ReturnType<typeof createEditUndo>;
