// Droid's built-in model catalog, read from `droid exec --help` (1.27.0): an "Available Models:" block of
// `<id>  <name>` rows, the CLI default marked " (default)", then "Model details:" rows
// `- <name>: supports reasoning: Yes; supported: [off, low, ...]; default: high`. The help needs no sign-in.
// Each model's effort values become its variants, sent as-is through the session's `reasoning_effort` option.
import type { ModelCatalog, ModelVariantOption } from "../../contracts.ts";

type Option = ModelCatalog["options"][number];

const DEFAULT_MARK = " (default)";
function effortOptions(values: readonly string[]): ModelVariantOption[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  if (!unique.length || (unique.length === 1 && unique[0].toLowerCase() === "none")) return [];
  return unique.map((id) => ({
    id, label: id === "xhigh" ? "Extra high" : `${id.charAt(0).toUpperCase()}${id.slice(1)}`,
  }));
}

export function normalizeDroidVariants(variants: readonly ModelVariantOption[]): ModelVariantOption[] {
  return variants.length === 1 && variants[0].id.trim().toLowerCase() === "none" ? [] : [...variants];
}

export function droidOptionVariants(option: Record<string, unknown>): ModelVariantOption[] | undefined {
  const meta = option._meta as { factory?: { supportedReasoningEfforts?: unknown } } | undefined;
  const values = meta?.factory?.supportedReasoningEfforts;
  return Array.isArray(values) ? effortOptions(values.filter((id): id is string => typeof id === "string")) : undefined;
}

function section(text: string, heading: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return [];
  const end = lines.findIndex((line, i) => i > start && line.trim() !== "" && !/^\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).filter((line) => line.trim() !== "");
}

/** The catalog `droid exec --help` lists, or null when the text has no model list (an older or other CLI). */
export function parseDroidHelpModels(text: string): ModelCatalog | null {
  const efforts = new Map<string, ModelVariantOption[]>();
  for (const line of section(text, "Model details:")) {
    const row = /^\s*-\s+(.+?):\s+supports reasoning:\s*(Yes|No);\s*supported:\s*\[([^\]]*)\]/.exec(line);
    if (!row || row[2] !== "Yes") continue;
    const values = row[3].split(",").map((value) => value.trim()).filter(Boolean);
    efforts.set(row[1], effortOptions(values));
  }
  let fallback: string | undefined;
  const options: Option[] = [];
  for (const line of section(text, "Available Models:")) {
    const row = /^\s+(\S+)\s{2,}(.+?)\s*$/.exec(line);
    if (!row || options.some((option) => option.id === row[1])) continue;
    const marked = row[2].endsWith(DEFAULT_MARK);
    const label = marked ? row[2].slice(0, -DEFAULT_MARK.length) : row[2];
    if (marked) fallback = row[1];
    const variants = efforts.get(label);
    options.push({ id: row[1], label, ...(variants?.length ? { variants } : {}) });
  }
  if (!options.length) return null;
  return { default: fallback ?? options[0].id, options };
}
