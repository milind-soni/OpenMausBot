import type { Workflow } from "./format.ts";

export const FILE_EXT = /\.(?:md|csv|json|txt|py|js|ts|tsx|html|ya?ml|pdf|png|jpe?g|sh|log|xlsx?|docx?|zip|toml|xml|sql)$/i;

export function fileTargetPattern(value: string, filename = FILE_EXT.test(value)): RegExp {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = filename ? "[\\w.-]" : "[\\w./-]";
  return new RegExp(`(?<!${before})${escaped}(?![\\w./-])`, "g");
}

/** File targets stay literal strings on disk. A matching input's saved default identifies the portion filled at replay. */
export function fileTargetParts(path: string, args: Workflow["args"]): string | Array<string | { $arg: string }> {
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
