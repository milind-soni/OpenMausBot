import type { Workflow, WorkflowStep } from "./format.ts";

export type FileTargetBindings = Record<string, Array<string | { $arg: string }>>;

/** Explicit file inputs whose saved defaults reconstruct their literal version-1 targets. */
export function parseFileTargets(value: unknown, workflow: Workflow): FileTargetBindings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > workflow.steps.length) return null;
  const targets = new Map(workflow.steps.filter((step) => step.kind === "file").map((step) => [step.id, step.path]));
  for (const [id, parts] of entries) {
    if (!targets.has(id) || !Array.isArray(parts) || !parts.length || parts.length > 40) return null;
    let path = "";
    let bound = false;
    for (const part of parts) {
      if (typeof part === "string") {
        if (part.length > 1_000) return null;
        path += part;
      } else {
        if (!part || typeof part !== "object" || Array.isArray(part) || Object.keys(part).length !== 1 || !Object.hasOwn(part, "$arg") || typeof part.$arg !== "string" || !Object.hasOwn(workflow.args, part.$arg)) return null;
        const value = workflow.args[part.$arg]?.default;
        if (typeof value !== "string" || !value || value.length > 1_000) return null;
        path += value;
        bound = true;
      }
      if (path.length > 1_000) return null;
    }
    if (!bound || path !== targets.get(id)) return null;
  }
  return Object.fromEntries(entries) as FileTargetBindings;
}

export function fileTargetParts(step: Extract<WorkflowStep, { kind: "file" }>, bindings: FileTargetBindings = {}): string | FileTargetBindings[string] {
  return Object.hasOwn(bindings, step.id) ? bindings[step.id]! : step.path;
}

export const FILE_EXT = /\.(?:md|csv|json|txt|py|js|ts|tsx|html|ya?ml|pdf|png|jpe?g|sh|log|xlsx?|docx?|zip|toml|xml|sql)$/i;

export function fileTargetPattern(value: string, filename = FILE_EXT.test(value)): RegExp {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = filename ? "[\\w.-]" : "[\\w./-]";
  return new RegExp(`(?<!${before})${escaped}(?![\\w./-])`, "g");
}

export function inferFileTargetParts(path: string, args: Workflow["args"]): string | FileTargetBindings[string] {
  const parts: Array<string | { $arg: string }> = [path];
  const inputs = Object.entries(args).filter((entry): entry is [string, { default: string; label?: string }] => typeof entry[1].default === "string" && entry[1].default.length > 0)
    .sort((left, right) => right[1].default.length - left[1].default.length);
  for (const [name, arg] of inputs) {
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (typeof part !== "string") continue;
      const pieces = part.split(fileTargetPattern(arg.default, arg.label === "file" || FILE_EXT.test(arg.default) || !/[\\/]/.test(arg.default)));
      if (pieces.length < 2) continue;
      parts.splice(i, 1, ...pieces.flatMap((piece, index) => index ? [{ $arg: name }, piece] : [piece]));
      i += pieces.length * 2 - 2;
    }
  }
  const clean = parts.filter((part) => part !== "");
  return clean.length === 1 && typeof clean[0] === "string" ? clean[0] : clean;
}
